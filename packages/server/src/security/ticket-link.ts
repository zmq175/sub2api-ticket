// Signed tokens carried in notification emails. WebCrypto only (Workers-safe).
//
// Ticket link code `k` (14-day deep-link access code, exchanged by POST /api/auth/link):
//   k   = base64url(UTF-8 "{exp36}.{ticketId}.{userId}.{mac}")
//   mac = base64url(first 16 bytes of HMAC-SHA256(HKDF(secret, 'ticket-link:' + generation),
//                                                  "{exp36}.{ticketId}.{userId}"))
//   exp = epoch milliseconds, lower-case base36; valid while now <= exp.
//   generation = the current link generation (settings `links`, see domain/links.ts): revoking
//   links raises it, so every code issued before no longer verifies.
//
// Unsubscribe token `t` (never expires; List-Unsubscribe URLs and POST /api/unsubscribe):
//   t   = base64url(UTF-8 "{userId}.{pref}.{mac}")
//   mac = base64url(HMAC-SHA256(HKDF(secret, 'unsubscribe'), "{userId}.{pref}"))   (all 32 bytes)
//
// Both MACs are checked with crypto.subtle.verify (constant time). The HKDF `info` differs, so a
// token of one kind can never verify as the other. Every malformed input verifies as null.
import { UNSUBSCRIBE_PREFS, type UnsubscribePref } from '@sub2api-ticket/shared'
import { deriveKey } from './derive-key'

// Shared with the web's token decoder (display only); re-exported for existing server imports.
export { UNSUBSCRIBE_PREFS, type UnsubscribePref }

export const LINK_TTL_MS = 14 * 24 * 60 * 60 * 1000

/** Longest encoded token accepted by the verifiers (real ones are ~140 chars). */
const MAX_TOKEN_CHARS = 512
const LINK_MAC_BYTES = 16
const UNSUB_MAC_BYTES = 32
const ID_RE = /^[A-Za-z0-9-]{1,64}$/
const EXP_RE = /^[0-9a-z]{1,11}$/
const B64U_RE = /^[A-Za-z0-9_-]+$/

const keyCache = new Map<string, Promise<CryptoKey>>()

/** HKDF info of the link-code key for a generation. */
const linkInfo = (generation: number) => `ticket-link:${generation}`

function assertGeneration(generation: number): void {
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new TypeError('generation must be a non-negative integer')
  }
}

function hmacKey(secret: string, info: string): Promise<CryptoKey> {
  const cacheKey = `${info}\0${secret}`
  let k = keyCache.get(cacheKey)
  if (!k) {
    k = deriveKey(secret, info).then((raw) =>
      crypto.subtle.importKey(
        'raw',
        raw as BufferSource,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify'],
      ),
    )
    keyCache.set(cacheKey, k)
    k.catch(() => keyCache.delete(cacheKey))
  }
  return k
}

function toB64u(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** Strict, canonical base64url (no padding) -> bytes, or null. Never throws. */
function fromB64u(s: string): Uint8Array | null {
  if (!B64U_RE.test(s) || s.length % 4 === 1) return null
  let bytes: Uint8Array
  try {
    bytes = Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
      c.charCodeAt(0),
    )
  } catch {
    return null
  }
  // Reject non-canonical encodings (spare bits in the last character).
  return toB64u(bytes) === s ? bytes : null
}

/** Decodes the outer base64url layer and splits it into exactly `n` dot-separated segments. */
function decodeSegments(token: unknown, n: number): string[] | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_CHARS) return null
  const bytes = fromB64u(token)
  if (!bytes) return null
  let text: string
  try {
    // ignoreBOM: keep a leading U+FEFF so it fails the segment checks (no malleable variants).
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
  const parts = text.split('.')
  return parts.length === n ? parts : null
}

const encodeText = (s: string) => toB64u(new TextEncoder().encode(s))

async function mac(secret: string, info: string, data: string, bytes: number): Promise<string> {
  const sig = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(secret, info),
    new TextEncoder().encode(data),
  )
  return toB64u(new Uint8Array(sig).slice(0, bytes))
}

let compareKey: Promise<CryptoKey> | undefined

/** Random per-isolate HMAC key used only to compare truncated MACs (created lazily: Workers-safe). */
function getCompareKey(): Promise<CryptoKey> {
  compareKey ??= crypto.subtle.importKey(
    'raw',
    crypto.getRandomValues(new Uint8Array(32)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
  compareKey.catch(() => {
    compareKey = undefined
  })
  return compareKey
}

/**
 * Constant-time check of an encoded MAC with crypto.subtle.verify. WebCrypto cannot verify a
 * truncated HMAC directly, so for the 16-byte link MAC the expected prefix is HMACed under a
 * random key and `verify` checks the given bytes against that tag (equal iff given === expected).
 */
async function macMatches(
  secret: string,
  info: string,
  data: string,
  encodedMac: string,
  bytes: number,
): Promise<boolean> {
  const given = fromB64u(encodedMac)
  if (!given || given.length !== bytes) return false
  const key = await hmacKey(secret, info)
  const msg = new TextEncoder().encode(data)
  if (bytes === UNSUB_MAC_BYTES)
    return crypto.subtle.verify('HMAC', key, given as BufferSource, msg)
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg)).slice(0, bytes)
  const cmp = await getCompareKey()
  const tag = await crypto.subtle.sign('HMAC', cmp, expected)
  return crypto.subtle.verify('HMAC', cmp, tag, given as BufferSource)
}

function assertId(name: string, v: string): void {
  if (!ID_RE.test(v)) throw new TypeError(`${name} is not a valid id`)
}

export async function signTicketLink(
  secret: string,
  {
    ticketId,
    userId,
    exp,
    generation,
  }: { ticketId: string; userId: string; exp: number; generation: number },
): Promise<string> {
  assertId('ticketId', ticketId)
  assertId('userId', userId)
  if (!Number.isSafeInteger(exp) || exp < 0) throw new TypeError('exp must be epoch milliseconds')
  assertGeneration(generation)
  const head = `${exp.toString(36)}.${ticketId}.${userId}`
  return encodeText(`${head}.${await mac(secret, linkInfo(generation), head, LINK_MAC_BYTES)}`)
}

/**
 * `{ ticketId, userId, exp }` when valid for the current `generation`, `'expired'` when authentic
 * but past `exp`, else null (a code of an earlier generation is simply invalid).
 */
export async function verifyTicketLink(
  secret: string,
  k: string,
  now: number,
  generation: number,
): Promise<{ ticketId: string; userId: string; exp: number } | 'expired' | null> {
  assertGeneration(generation)
  const parts = decodeSegments(k, 4)
  if (!parts) return null
  const [exp36, ticketId, userId, m] = parts as [string, string, string, string]
  if (!EXP_RE.test(exp36) || !ID_RE.test(ticketId) || !ID_RE.test(userId)) return null
  const exp = Number.parseInt(exp36, 36)
  if (!Number.isSafeInteger(exp)) return null
  const head = `${exp36}.${ticketId}.${userId}`
  if (!(await macMatches(secret, linkInfo(generation), head, m, LINK_MAC_BYTES))) return null
  return now > exp ? 'expired' : { ticketId, userId, exp }
}

function isPref(v: string): v is UnsubscribePref {
  return (UNSUBSCRIBE_PREFS as readonly string[]).includes(v)
}

export async function signUnsubscribe(
  secret: string,
  userId: string,
  pref: UnsubscribePref,
): Promise<string> {
  assertId('userId', userId)
  if (!isPref(pref)) throw new TypeError('unknown notification pref')
  const head = `${userId}.${pref}`
  return encodeText(`${head}.${await mac(secret, 'unsubscribe', head, UNSUB_MAC_BYTES)}`)
}

export async function verifyUnsubscribe(
  secret: string,
  t: string,
): Promise<{ userId: string; pref: UnsubscribePref } | null> {
  const parts = decodeSegments(t, 3)
  if (!parts) return null
  const [userId, pref, m] = parts as [string, string, string]
  if (!ID_RE.test(userId) || !isPref(pref)) return null
  if (!(await macMatches(secret, 'unsubscribe', `${userId}.${pref}`, m, UNSUB_MAC_BYTES))) {
    return null
  }
  return { userId, pref }
}
