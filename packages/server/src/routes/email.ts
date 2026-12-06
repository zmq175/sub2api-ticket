import {
  EmailSettingsPut,
  type Locale,
  NotificationSettings,
  type TemplateKind,
  TemplatePut,
  TestEmailBody,
} from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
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
import { getPrefs, putPrefs } from '../domain/prefs'
import { checkRateLimit } from '../domain/rate-limit'
import type { UserRow } from '../domain/users'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import { MailError, type MailMessage } from '../mail/message'
import {
  getTemplate,
  isLocale,
  isTemplateKind,
  listTemplates,
  putTemplate,
  renderTemplate,
  resetTemplate,
  sampleVars,
  validateTemplate,
} from '../mail/templates'
import { createTransport, TransportUnavailableError } from '../mail/transports'

const TEST_SENDS_PER_MINUTE = 5
const MINUTE = 60_000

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
      // MailError messages are secret-free by construction (see smtp.ts / transports.ts).
      deps.logger.warn('test email failed', { provider: cfg.provider, error: e.message })
      throw new AppError(502, 'EMAIL_SEND_FAILED', e.message)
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
      renderTemplate(body, sampleVars(t.kind, t.locale), { kind: t.kind, locale: t.locale }),
    )
  })
}
