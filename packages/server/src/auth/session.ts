import { jwtVerify, SignJWT } from 'jose'

export const SESSION_TTL_MS = 12 * 3600 * 1000

const keyCache = new Map<string, Promise<Uint8Array>>()

/** HKDF-SHA256(APP_SECRET, info='session') -> 32-byte HS256 key. WebCrypto only. */
function sessionKey(secret: string): Promise<Uint8Array> {
  let k = keyCache.get(secret)
  if (!k) {
    k = (async () => {
      const enc = new TextEncoder()
      const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, [
        'deriveBits',
      ])
      const bits = await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode('session') },
        base,
        256,
      )
      return new Uint8Array(bits)
    })()
    keyCache.set(secret, k)
    // Do not cache a rejection: later requests must retry derivation.
    k.catch(() => keyCache.delete(secret))
  }
  return k
}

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
