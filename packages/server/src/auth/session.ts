import { jwtVerify, SignJWT } from 'jose'
import { deriveKey } from '../security/derive-key'

export const SESSION_TTL_MS = 12 * 3600 * 1000

const sessionKey = (secret: string) => deriveKey(secret, 'session')

export async function signSession(
  secret: string,
  userId: string,
  now: number,
): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = now + SESSION_TTL_MS
  const token = await new SignJWT({ ems: expiresAt })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt(Math.floor(now / 1000))
    // +1s slack: the exact deadline is enforced via `ems` below (jose treats exp <= now as expired).
    .setExpirationTime(Math.ceil(expiresAt / 1000) + 1)
    .sign(await sessionKey(secret))
  return { token, expiresAt }
}

export async function verifySession(
  secret: string,
  token: string,
  now: number,
): Promise<{ userId: string } | null> {
  try {
    const { payload } = await jwtVerify(token, await sessionKey(secret), {
      algorithms: ['HS256'],
      currentDate: new Date(now),
    })
    // Millisecond-exact expiry (the standard `exp` claim only has second resolution).
    if (typeof payload.ems !== 'number' || now > payload.ems) return null
    if (typeof payload.sub !== 'string' || payload.sub === '') return null
    return { userId: payload.sub }
  } catch {
    return null
  }
}
