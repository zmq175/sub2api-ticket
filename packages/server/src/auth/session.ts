import { jwtVerify, SignJWT } from 'jose'
import { deriveKey } from '../security/derive-key'

export const SESSION_TTL_MS = 12 * 3600 * 1000

/**
 * A link session (from POST /api/auth/link) is limited to one ticket. Carried in the token as
 * `scp: { t: ticketId, n: number, g: linkGeneration }`; a token whose `scp` is present but
 * malformed (including one without `g`) is invalid. The middleware compares `g` with the current
 * link generation, so revoking links ends every link session.
 */
export interface SessionScope {
  ticketId: string
  number: number
  generation: number
}

const sessionKey = (secret: string) => deriveKey(secret, 'session')

export async function signSession(
  secret: string,
  userId: string,
  now: number,
  opts: { scope?: SessionScope; expiresAt?: number } = {},
): Promise<{ token: string; expiresAt: number }> {
  // Never longer than an ordinary session; a link session may end earlier (with its link code).
  const expiresAt = Math.min(now + SESSION_TTL_MS, opts.expiresAt ?? Number.POSITIVE_INFINITY)
  const claims: Record<string, unknown> = { ems: expiresAt }
  if (opts.scope) {
    claims.scp = { t: opts.scope.ticketId, n: opts.scope.number, g: opts.scope.generation }
  }
  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt(Math.floor(now / 1000))
    // +1s slack: the exact deadline is enforced via `ems` below (jose treats exp <= now as expired).
    .setExpirationTime(Math.ceil(expiresAt / 1000) + 1)
    .sign(await sessionKey(secret))
  return { token, expiresAt }
}

function parseScope(v: unknown): SessionScope | null {
  if (typeof v !== 'object' || v === null) return null
  const { t, n, g } = v as { t?: unknown; n?: unknown; g?: unknown }
  if (typeof t !== 'string' || t === '' || t.length > 64) return null
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) return null
  if (typeof g !== 'number' || !Number.isSafeInteger(g) || g < 0) return null
  return { ticketId: t, number: n, generation: g }
}

export async function verifySession(
  secret: string,
  token: string,
  now: number,
): Promise<{ userId: string; scope?: SessionScope } | null> {
  try {
    const { payload } = await jwtVerify(token, await sessionKey(secret), {
      algorithms: ['HS256'],
      currentDate: new Date(now),
    })
    // Millisecond-exact expiry (the standard `exp` claim only has second resolution).
    if (typeof payload.ems !== 'number' || now > payload.ems) return null
    if (typeof payload.sub !== 'string' || payload.sub === '') return null
    if (!('scp' in payload)) return { userId: payload.sub }
    const scope = parseScope(payload.scp)
    return scope ? { userId: payload.sub, scope } : null
  } catch {
    return null
  }
}
