import type { Role } from '@sub2api-ticket/shared'
import type { MiddlewareHandler } from 'hono'
import type { AppDeps } from '../deps'
import { getLinkAccess } from '../domain/links'
import { getUserById, resolveRole, type UserRow } from '../domain/users'
import { AppError } from '../errors'
import { type SessionScope, verifySession } from './session'

/** `scope` is set for link sessions (POST /api/auth/link) and null for ordinary ones. */
export type AuthVars = { user: UserRow; role: Role; scope: SessionScope | null }
export type AuthEnv = { Variables: AuthVars }

/**
 * Which link (scoped) sessions a route admits. Unmarked routes admit none (default deny):
 * - `session`: any scoped session (e.g. /me, attachments, categories).
 * - `ticket`: only when the route's `:number` is exactly the session's ticket number
 *   (ticket detail, public reply, reopen, rating, agent detail).
 */
export type ScopedAccess = 'session' | 'ticket'
export interface AuthOptions {
  scoped?: ScopedAccess
}

/** Route mark for the scoped-session whitelist: `requireAuth(deps, allowScoped('ticket'))`. */
export function allowScoped(access: ScopedAccess = 'session'): AuthOptions {
  return { scoped: access }
}

export const scopeRestricted = () =>
  new AppError(403, 'SCOPE_RESTRICTED', 'This link only grants access to a single ticket')

/**
 * The single enforcement point for link sessions: every authenticated route goes through here, so
 * a route that is not marked with `allowScoped` can never be reached with a scoped session.
 * Scoped sessions are revalidated on every request: user active (USER_DISABLED), links still
 * enabled (LINKS_DISABLED) and not revoked since the session was issued (its link generation is
 * the current one, else SESSION_INVALID, exactly like an expired session; an unreadable `links`
 * row admits no link session at all). Both come from one read of two small settings rows, for
 * scoped sessions only. The role stays live.
 */
export function requireAuth(deps: AppDeps, opts: AuthOptions = {}): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')
    const session = m ? await verifySession(deps.env.APP_SECRET, m[1] as string, deps.now()) : null
    if (!session) throw new AppError(401, 'SESSION_INVALID', 'Session missing or invalid')
    const user = await getUserById(deps.db, session.userId)
    if (!user) throw new AppError(401, 'SESSION_INVALID', 'Session missing or invalid')
    if (user.status !== 'active') throw new AppError(403, 'USER_DISABLED', 'Account is disabled')
    const scope = session.scope ?? null
    if (scope) {
      const links = await getLinkAccess(deps)
      if (!links.enabled) throw new AppError(403, 'LINKS_DISABLED', 'Email links are turned off')
      // An unreadable generation (null) matches no session: fail closed, like an expired one.
      if (links.generation === null || scope.generation !== links.generation) {
        throw new AppError(401, 'SESSION_INVALID', 'Session missing or invalid')
      }
      if (!opts.scoped) throw scopeRestricted()
      // Exact string match: no other spelling of the number (e.g. leading zeros) is admitted.
      if (opts.scoped === 'ticket' && c.req.param('number') !== String(scope.number)) {
        throw scopeRestricted()
      }
    }
    c.set('user', user)
    c.set('scope', scope)
    c.set('role', await resolveRole(deps.db, user, deps.env.BOOTSTRAP_ADMIN_EMAILS))
    await next()
  }
}

export function requireRole(...roles: Role[]): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    if (!roles.includes(c.get('role'))) throw new AppError(403, 'FORBIDDEN', 'Insufficient role')
    await next()
  }
}
