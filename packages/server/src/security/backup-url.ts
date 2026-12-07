// Workers-safe. Signed backup download links: `/api/backup-download/{id}?u={userId}&exp={ms}&sig=…`.
// The link carries no session token; it is bound to the backup, the admin who asked for it and its
// expiry, with its own HKDF key (info `backup-download`).
import { DOWNLOAD_LINK_TTL_MS } from '@sub2api-ticket/shared'
import { deriveKey } from './derive-key'

const SIG_RE = /^[A-Za-z0-9_-]{43}$/
/** Ids are UUIDs; anything with a `.` could make two (id, user) pairs sign the same message. */
const ID_RE = /^[A-Za-z0-9-]{1,64}$/

const keyCache = new Map<string, Promise<CryptoKey>>()

/** The HMAC key, imported once per secret (a failed import is not cached). */
function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keyCache.get(secret)
  if (!k) {
    k = deriveKey(secret, 'backup-download').then((raw) =>
      crypto.subtle.importKey(
        'raw',
        raw as BufferSource,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify'],
      ),
    )
    keyCache.set(secret, k)
    k.catch(() => keyCache.delete(secret))
  }
  return k
}

function toBase64Url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function fromBase64Url(s: string): Uint8Array {
  const bin = atob(s.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
}

const message = (id: string, userId: string, exp: string) =>
  new TextEncoder().encode(`${id}.${userId}.${exp}`)

/** A link valid for DOWNLOAD_LINK_TTL_MS (5 minutes) from `now`. */
export async function signBackupUrl(
  secret: string,
  id: string,
  userId: string,
  now: number,
): Promise<{ url: string; expiresAt: number }> {
  if (!ID_RE.test(id) || !ID_RE.test(userId)) throw new Error('invalid backup link subject')
  const expiresAt = now + DOWNLOAD_LINK_TTL_MS
  const sig = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(secret),
    message(id, userId, String(expiresAt)),
  )
  const q = new URLSearchParams({
    u: userId,
    exp: String(expiresAt),
    sig: toBase64Url(new Uint8Array(sig)),
  })
  return { url: `/api/backup-download/${id}?${q}`, expiresAt }
}

/**
 * True when `sig` signs (id, userId, exp) and `exp` has not passed. Malformed, tampered and
 * expired links are all just false. The comparison is WebCrypto's (constant time).
 */
export async function verifyBackupUrl(
  secret: string,
  id: string,
  userId: string,
  exp: string,
  sig: string,
  now: number,
): Promise<boolean> {
  if (!ID_RE.test(id) || !ID_RE.test(userId)) return false
  if (!/^\d{1,16}$/.test(exp) || !SIG_RE.test(sig)) return false
  const sigBytes = fromBase64Url(sig)
  // Reject non-canonical encodings (the last char carries spare bits).
  if (toBase64Url(sigBytes) !== sig) return false
  const valid = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret),
    sigBytes as BufferSource,
    message(id, userId, exp),
  )
  return valid && now <= Number(exp)
}
