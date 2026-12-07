import {
  EmailSettingsPut,
  type Locale,
  NotificationSettings,
  type PublicSiteDto,
  type TemplateKind,
  TemplatePut,
  TestEmailBody,
} from '@sub2api-ticket/shared'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import { writeAudit } from '../domain/audit'
import {
  getDecryptedEmailConfig,
  getEmailSettings,
  getNotificationSettings,
  putEmailSettings,
  putNotificationSettings,
  toEmailSettingsDto,
} from '../domain/email-settings'
import { effectiveOpenInSiteUrl, generalSettingsFrom, logoHashOf } from '../domain/general-settings'
import { publicTurnstileSiteKey } from '../domain/limits'
import { listOutbox, OutboxQuery, resendFailedOutbox, resendOutbox } from '../domain/outbox'
import { getPrefs, putPrefs, setPref } from '../domain/prefs'
import { checkRateLimit } from '../domain/rate-limit'
import { readSettingsJson } from '../domain/settings'
import { GENERAL_KEY, LIMITS_KEY, NOTIFICATIONS_KEY } from '../domain/settings-keys'
import type { UserRow } from '../domain/users'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import { LOGGED_ERROR_CHARS, MailError, type MailMessage } from '../mail/message'
import {
  getTemplate,
  isLocale,
  isTemplateKind,
  listTemplates,
  putTemplate,
  renderTemplate,
  resetTemplate,
  sampleUpdates,
  sampleVars,
  validateTemplate,
} from '../mail/templates'
import { createTransport, TransportUnavailableError } from '../mail/transports'
import { clientIp } from '../security/client-ip'
import { type UnsubscribePref, verifyUnsubscribe } from '../security/ticket-link'

const TEST_SENDS_PER_MINUTE = 5
/** Per client IP, shared by both unsubscribe endpoints (they need no auth). */
const UNSUBSCRIBES_PER_MINUTE = 30
const MINUTE = 60_000

const UnsubscribeBody = z.object({ t: z.string() })

/**
 * Verifies a signed unsubscribe token and turns its pref off (idempotent). Any of the four prefs
 * is accepted for any user (see setPref); a valid token for a user that no longer exists is
 * accepted without writing. Throws 429 RATE_LIMITED or 403 LINK_INVALID.
 */
async function unsubscribe(deps: AppDeps, c: Context, t: string): Promise<UnsubscribePref> {
  await checkRateLimit(
    deps.db,
    deps.dialect,
    `unsubscribe:${clientIp(c, deps.clientIpSource)}`,
    UNSUBSCRIBES_PER_MINUTE,
    MINUTE,
    deps.now(),
  )
  const v = await verifyUnsubscribe(deps.env.APP_SECRET, t)
  if (!v) throw new AppError(403, 'LINK_INVALID', 'This link is invalid')
  await setPref(deps, v.userId, v.pref, false)
  return v.pref
}

/**
 * RFC 8058 one-click unsubscribe: mail clients POST `List-Unsubscribe=One-Click` (any body and
 * content type is accepted; the token is in the query string). No auth, CSRF or Origin check:
 * the signed token is the only credential. Lives outside /api because it is the
 * `List-Unsubscribe` URL itself; GET on the same path stays the SPA page, which never unsubscribes.
 */
export function registerOneClickUnsubscribe(app: Hono, deps: AppDeps): void {
  app.post('/unsubscribe', async (c) => {
    try {
      await unsubscribe(deps, c, c.req.query('t') ?? '')
    } catch (e) {
      if (!(e instanceof AppError)) throw e
      const msg =
        e.code === 'LINK_INVALID' ? 'This unsubscribe link is invalid.\n' : `${e.message}\n`
      return c.text(msg, e.status as 403)
    }
    return c.text('You have been unsubscribed.\n')
  })
}

function parseTarget(kind: string, locale: string): { kind: TemplateKind; locale: Locale } {
  if (!isTemplateKind(kind) || !isLocale(locale)) {
    throw new AppError(404, 'NOT_FOUND', 'Template not found')
  }
  return { kind, locale }
}

/** Sends the `test` template to `to` right now (no outbox), in the admin's own locale. */
async function sendTestEmail(deps: AppDeps, actor: UserRow, to: string): Promise<void> {
  const cfg = await getDecryptedEmailConfig(deps)
  if (!cfg) {
    throw new AppError(
      409,
      'EMAIL_NOT_CONFIGURED',
      'Email sending is not enabled or not configured',
    )
  }
  const notif = await getNotificationSettings(deps)
  const locale: Locale = actor.locale && isLocale(actor.locale) ? actor.locale : notif.defaultLocale
  const tpl = await getTemplate(deps.db, 'test', locale)
  const rendered = renderTemplate(tpl, { 'site.name': notif.siteName }, { kind: 'test', locale })
  const host = new URL(deps.env.PUBLIC_URL).hostname
  const msg: MailMessage = {
    from: { name: cfg.fromName, address: cfg.fromAddress },
    to,
    replyTo: cfg.replyTo || undefined,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    messageId: `<test-${uuidv7()}@${host}>`,
    headers: {},
  }
  await writeAudit(
    deps.db,
    {
      actorId: actor.id,
      action: 'email.test',
      targetType: 'settings',
      targetId: 'email',
      data: { to },
    },
    deps.now(),
  )
  try {
    await createTransport(deps, cfg).send(msg)
  } catch (e) {
    if (e instanceof TransportUnavailableError) {
      throw new AppError(
        422,
        'EMAIL_TRANSPORT_UNAVAILABLE',
        `The saved sending method (${cfg.provider}${cfg.smtp ? ` / ${cfg.smtp.secure}` : ''}) is not available on this runtime`,
      )
    }
    if (e instanceof MailError) {
      // MailError messages are secret-free by construction (see smtp.ts / transports.ts). The
      // response carries no text chosen by the remote server (an SMTP reply shows only its code);
      // the log keeps the first LOGGED_ERROR_CHARS characters of the full message.
      deps.logger.warn('test email failed', {
        provider: cfg.provider,
        error: e.message.slice(0, LOGGED_ERROR_CHARS),
      })
      throw new AppError(502, 'EMAIL_SEND_FAILED', e.publicMessage)
    }
    throw e
  }
}

export function registerEmailRoutes(api: Hono, deps: AppDeps): void {
  const auth = requireAuth(deps)
  const admin = requireRole('admin')

  api.get('/admin/email/settings', auth, admin, async (c) =>
    c.json(toEmailSettingsDto(await getEmailSettings(deps), deps.mailCapabilities)),
  )
  api.put('/admin/email/settings', auth, admin, async (c) => {
    const body = EmailSettingsPut.parse(await c.req.json())
    return c.json(await putEmailSettings(deps, c.get('user').id, body))
  })

  api.get('/admin/email/notifications', auth, admin, async (c) =>
    c.json(await getNotificationSettings(deps)),
  )
  api.put('/admin/email/notifications', auth, admin, async (c) => {
    const body = NotificationSettings.parse(await c.req.json())
    return c.json(await putNotificationSettings(deps, c.get('user').id, body))
  })

  api.post('/admin/email/test', auth, admin, async (c) => {
    const { to } = TestEmailBody.parse(await c.req.json())
    const user = c.get('user')
    await checkRateLimit(
      deps.db,
      deps.dialect,
      `email-test:${user.id}`,
      TEST_SENDS_PER_MINUTE,
      MINUTE,
      deps.now(),
    )
    await sendTestEmail(deps, user, to)
    return c.json({ ok: true })
  })

  // Any signed-in user; the accepted keys depend on the role (see domain/prefs.ts).
  api.get('/me/notifications', auth, async (c) =>
    c.json(await getPrefs(deps.db, c.get('user'), c.get('role'))),
  )
  api.put('/me/notifications', auth, async (c) =>
    c.json(await putPrefs(deps, c.get('user'), c.get('role'), await c.req.json())),
  )

  // Anonymous: branding for every page (and the link error, banner and unsubscribe pages), plus
  // the Turnstile site key while it is enabled. Nothing else from the settings is exposed.
  // One query; no secret is opened (the stored Turnstile settings are read as they are) and the
  // logo hash is the one stored with the logo.
  api.get('/public/site', async (c) => {
    const rows = await readSettingsJson(deps.db, [GENERAL_KEY, NOTIFICATIONS_KEY, LIMITS_KEY])
    const g = generalSettingsFrom(rows, deps.env)
    const hash = await logoHashOf(g)
    const body: PublicSiteDto = {
      siteName: g.siteName,
      openInSiteUrl: effectiveOpenInSiteUrl(g, deps.env),
      logoUrl: hash ? `/api/public/logo?v=${hash.slice(0, 8)}` : null,
      primaryColor: g.primaryColor,
      defaultLocale: g.defaultLocale,
      turnstileSiteKey: publicTurnstileSiteKey(rows.get(LIMITS_KEY)),
    }
    c.header('Cache-Control', 'public, max-age=60')
    return c.json(body)
  })

  // Public: the signed token is the credential (the /unsubscribe page posts it after a click).
  api.post('/unsubscribe', async (c) => {
    const { t } = UnsubscribeBody.parse(await c.req.json())
    return c.json({ ok: true, kind: await unsubscribe(deps, c, t) })
  })

  api.get('/admin/email/templates', auth, admin, async (c) => c.json(await listTemplates(deps.db)))
  api.put('/admin/email/templates/:kind/:locale', auth, admin, async (c) => {
    const t = parseTarget(c.req.param('kind'), c.req.param('locale'))
    const body = TemplatePut.parse(await c.req.json())
    return c.json(await putTemplate(deps, c.get('user').id, t.kind, t.locale, body))
  })
  api.delete('/admin/email/templates/:kind/:locale', auth, admin, async (c) => {
    const t = parseTarget(c.req.param('kind'), c.req.param('locale'))
    return c.json(await resetTemplate(deps, c.get('user').id, t.kind, t.locale))
  })
  api.post('/admin/email/templates/:kind/:locale/preview', auth, admin, async (c) => {
    const t = parseTarget(c.req.param('kind'), c.req.param('locale'))
    const body = TemplatePut.parse(await c.req.json())
    validateTemplate(body, t.kind)
    return c.json(
      renderTemplate(body, sampleVars(t.kind, t.locale), {
        kind: t.kind,
        locale: t.locale,
        updateItems: sampleUpdates(t.locale),
      }),
    )
  })

  api.get('/admin/email/outbox', auth, admin, async (c) =>
    c.json(await listOutbox(deps, OutboxQuery.parse(c.req.query()))),
  )
  // At most RESEND_FAILED_LIMIT rows per call; returns `{ count }`.
  api.post('/admin/email/outbox/resend-failed', auth, admin, async (c) =>
    c.json(await resendFailedOutbox(deps, c.get('user').id)),
  )
  api.post('/admin/email/outbox/:id/resend', auth, admin, async (c) =>
    c.json(await resendOutbox(deps, c.get('user').id, c.req.param('id'))),
  )
}
