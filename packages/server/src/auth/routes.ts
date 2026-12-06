import { ExchangeBody } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import type { AppDeps } from '../deps'
import { getNotificationSettings } from '../domain/email-settings'
import {
  bindPendingMember,
  localeFromLang,
  resolveRole,
  upsertUserFromProfile,
} from '../domain/users'
import { AppError } from '../errors'
import { fetchProfile, Sub2apiUnavailableError } from '../integrations/sub2api'
import { requireAuth } from './middleware'
import { signSession } from './session'

export function registerAuthRoutes(api: Hono, deps: AppDeps): void {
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
      fallback: (await getNotificationSettings(deps)).defaultLocale,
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

  api.get('/me', requireAuth(deps), (c) => {
    const user = c.get('user')
    return c.json({
      user: { id: user.id, email: user.email, username: user.username, role: c.get('role') },
    })
  })
}
