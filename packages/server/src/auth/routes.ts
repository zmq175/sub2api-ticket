import { ExchangeBody, LinkExchangeBody } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import type { AppDeps } from '../deps'
import { getStoredNotificationSettings } from '../domain/email-settings'
import { getLinkAccess } from '../domain/links'
import { checkRateLimit } from '../domain/rate-limit'
import {
  bindPendingMember,
  getUserById,
  localeFromLang,
  resolveRole,
  upsertUserFromProfile,
} from '../domain/users'
import { AppError } from '../errors'
import { fetchProfile, Sub2apiUnavailableError } from '../integrations/sub2api'
import { clientIp } from '../security/client-ip'
import { verifyTicketLink } from '../security/ticket-link'
import { type AuthEnv, allowScoped, requireAuth } from './middleware'
import { signSession } from './session'

/**
 * Per client IP: the exchange is unauthenticated and each attempt verifies a MAC. A mail client
 * opens one link per click, so 30 a minute is generous for people behind a shared address.
 */
const LINK_EXCHANGES_PER_MINUTE = 30
const MINUTE = 60_000

const linkInvalid = () => new AppError(403, 'LINK_INVALID', 'This link is invalid')

export function registerAuthRoutes(api: Hono, deps: AppDeps): void {
  // Session tokens must never be stored by a browser or proxy cache (errors included).
  for (const path of ['/auth/exchange', '/auth/link']) {
    api.use(path, async (c, next) => {
      await next()
      c.res.headers.set('Cache-Control', 'no-store')
    })
  }

  api.post('/auth/exchange', async (c) => {
    const { token, lang } = ExchangeBody.parse(await c.req.json())
    let profile: Awaited<ReturnType<typeof fetchProfile>>
    try {
      profile = await fetchProfile(deps.env.SUB2API_BASE_URL, token, deps.fetch)
    } catch (err) {
      if (err instanceof Sub2apiUnavailableError) {
        deps.logger.warn('sub2api token exchange failed', {
          code: err.code,
          kind: err.kind,
          upstream_status: err.upstreamStatus,
        })
      } else if (err instanceof AppError) {
        deps.logger.warn('sub2api token exchange failed', { code: err.code })
      }
      throw err
    }
    const user = await upsertUserFromProfile(deps.db, profile, deps.now(), {
      given: localeFromLang(lang),
      fallback: (await getStoredNotificationSettings(deps)).defaultLocale,
    })
    if (user.status !== 'active') throw new AppError(403, 'USER_DISABLED', 'Account is disabled')
    await bindPendingMember(deps.db, user)
    const role = await resolveRole(deps.db, user, deps.env.BOOTSTRAP_ADMIN_EMAILS)
    const { token: session, expiresAt } = await signSession(
      deps.env.APP_SECRET,
      user.id,
      deps.now(),
    )
    return c.json({
      session,
      expiresAt,
      user: { id: user.id, email: user.email, username: user.username, role },
    })
  })

  /**
   * Deep link from a notification mail -> a session scoped to that one ticket. Every failure after
   * the code's MAC (wrong ticket, unknown or disabled user, recipient neither the requester nor
   * current staff) is the same LINK_INVALID, so the response reveals nothing about why. A code of
   * an earlier link generation (links revoked since) fails its MAC: LINK_INVALID too. With links
   * switched off the answer is LINKS_DISABLED whatever the body.
   */
  api.post('/auth/link', async (c) => {
    const now = deps.now()
    await checkRateLimit(
      deps.db,
      deps.dialect,
      `auth-link:${clientIp(c, deps.clientIpSource)}`,
      LINK_EXCHANGES_PER_MINUTE,
      MINUTE,
      now,
    )
    const links = await getLinkAccess(deps)
    if (!links.enabled) throw new AppError(403, 'LINKS_DISABLED', 'Email links are turned off')
    const { number, k } = LinkExchangeBody.parse(await c.req.json())
    // An unreadable `links` row verifies no code (fail closed until links are revoked).
    if (links.generation === null) throw linkInvalid()
    const v = await verifyTicketLink(deps.env.APP_SECRET, k, now, links.generation)
    if (v === 'expired') throw new AppError(403, 'LINK_EXPIRED', 'This link has expired')
    if (!v) throw linkInvalid()
    const ticket = await deps.db
      .selectFrom('tickets')
      .select(['id', 'number', 'requesterId'])
      .where('number', '=', number)
      .executeTakeFirst()
    if (!ticket || ticket.id !== v.ticketId) throw linkInvalid()
    const user = await getUserById(deps.db, v.userId)
    if (user?.status !== 'active') throw linkInvalid()
    const role = await resolveRole(deps.db, user, deps.env.BOOTSTRAP_ADMIN_EMAILS)
    if (ticket.requesterId !== user.id && role === 'user') throw linkInvalid()
    const { token: session, expiresAt } = await signSession(deps.env.APP_SECRET, user.id, now, {
      scope: { ticketId: ticket.id, number: ticket.number, generation: links.generation },
      expiresAt: v.exp,
    })
    return c.json({
      session,
      expiresAt,
      user: { id: user.id, email: user.email, username: user.username, role },
      scope: { ticketNumber: ticket.number },
    })
  })

  const me = api as unknown as Hono<AuthEnv>
  me.get('/me', requireAuth(deps, allowScoped()), (c) => {
    const user = c.get('user')
    const scope = c.get('scope')
    return c.json({
      user: { id: user.id, email: user.email, username: user.username, role: c.get('role') },
      scope: scope ? { ticketNumber: scope.number } : null,
    })
  })
}
