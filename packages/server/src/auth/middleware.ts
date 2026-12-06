import type { Role } from '@sub2api-ticket/shared'
import type { MiddlewareHandler } from 'hono'
import type { AppDeps } from '../deps'
import { getUserById, resolveRole, type UserRow } from '../domain/users'
import { AppError } from '../errors'
import { verifySession } from './session'

export type AuthVars = { user: UserRow; role: Role }
export type AuthEnv = { Variables: AuthVars }

export function requireAuth(deps: AppDeps): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const m = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')
    const session = m ? await verifySession(deps.env.APP_SECRET, m[1] as string, deps.now()) : null
    if (!session) throw new AppError(401, 'SESSION_INVALID', 'Session missing or invalid')
    const user = await getUserById(deps.db, session.userId)
    if (!user) throw new AppError(401, 'SESSION_INVALID', 'Session missing or invalid')
    if (user.status !== 'active') throw new AppError(403, 'USER_DISABLED', 'Account is disabled')
    c.set('user', user)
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
