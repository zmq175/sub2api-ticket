import { deriveKey } from './derive-key'

const VALID_MS = 10 * 60_000
const BUCKET_MS = 5 * 60_000
const SIG_RE = /^[A-Za-z0-9_-]{43}$/

const keyCache = new Map<string, Promise<CryptoKey>>()

/** The HMAC key, imported once per secret (a failed import is not cached). */
function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keyCache.get(secret)
  if (!k) {
    k = deriveKey(secret, 'file-url').then((raw) =>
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

const GENERATION_RE = /^(0|[1-9]\d{0,15})$/

/** MAC input: the generation is bound into the signature, so it cannot be swapped in the URL. */
const macInput = (id: string, exp: number | string, generation: number | string) =>
  new TextEncoder().encode(`${id}.${exp}.${generation}`)

/**
 * `exp` is rounded up to a 5-minute boundary so repeated renders share a cacheable URL. The URL is
 * bound to the current link generation (`g`): revoking links (domain/links.ts) also ends every
 * attachment URL signed before.
 */
export async function signFileUrl(
  secret: string,
  id: string,
  now: number,
  generation: number,
): Promise<{ url: string; expiresAt: number }> {
  const expiresAt = Math.ceil((now + VALID_MS) / BUCKET_MS) * BUCKET_MS
  const sig = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(secret),
    macInput(id, expiresAt, generation),
  )
  return {
    url: `/api/files/${id}?exp=${expiresAt}&sig=${toBase64Url(new Uint8Array(sig))}&g=${generation}`,
    expiresAt,
  }
}

/**
 * Checks the MAC over (id, exp, g from the URL) first, reading nothing; only a genuine URL costs a
 * call to `currentGeneration` (a settings read). A URL of another generation, or any URL while
 * the generation cannot be read (null), is invalid, even if it has also expired.
 */
export async function verifyFileUrl(
  secret: string,
  id: string,
  q: { exp: string; sig: string; g: string },
  now: number,
  currentGeneration: () => Promise<number | null>,
): Promise<'ok' | 'expired' | 'invalid'> {
  const { exp, sig, g } = q
  if (!/^\d{1,16}$/.test(exp) || !SIG_RE.test(sig) || !GENERATION_RE.test(g)) return 'invalid'
  const sigBytes = fromBase64Url(sig)
  // Reject non-canonical encodings (the last char carries spare bits).
  if (toBase64Url(sigBytes) !== sig) return 'invalid'
  const valid = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret),
    sigBytes as BufferSource,
    macInput(id, exp, g),
  )
  if (!valid) return 'invalid'
  const current = await currentGeneration()
  if (current === null || g !== String(current)) return 'invalid'
  return now > Number(exp) ? 'expired' : 'ok'
}
