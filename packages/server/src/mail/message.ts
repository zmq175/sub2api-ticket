// RFC 5322 / MIME message builder. Workers-safe: TextEncoder + WebCrypto only (no node:*, no Buffer).

/**
 * How the outbox treats a failed send (ruling R15):
 * - `config`: the sending setup itself is broken (credentials, TLS, unreachable host, transport not
 *   available here). Every message would fail the same way: delivery pauses, no attempt is used.
 * - `permanent`: this message can never be delivered (bad recipient, rejected content): the row fails.
 * - `transient`: try this message again later (backoff).
 */
export type MailErrorKind = 'config' | 'permanent' | 'transient'

/** Any delivery failure. `permanent` = retrying the same send cannot help (bad address, 5xx,
 *  invalid message); `kind` adds whether the cause is the configuration (see MailErrorKind). */
export class MailError extends Error {
  readonly permanent: boolean
  readonly kind: MailErrorKind
  /** The message without text the remote server chose (e.g. an SMTP reply): safe to return in
   *  an API response. `message` keeps the full text for the logs and the delivery record. */
  readonly publicMessage: string
  constructor(
    message: string,
    permanent: boolean,
    opts: { config?: boolean; publicMessage?: string } = {},
  ) {
    super(message)
    this.name = 'MailError'
    this.permanent = permanent
    this.kind = opts.config ? 'config' : permanent ? 'permanent' : 'transient'
    this.publicMessage = opts.publicMessage ?? message
  }
}

/** Longest failure text written to the log (the full text may quote the remote server). */
export const LOGGED_ERROR_CHARS = 200

/** Message of the transient error thrown when a send's overall deadline fires. */
export function deadlineText(ms: number): string {
  return `timed out after ${ms / 1000}s`
}

export interface MailMessage {
  from: { name: string; address: string }
  to: string
  replyTo?: string
  subject: string
  text: string
  html: string
  /** `<id@host>` (a bare `id@host` is wrapped in angle brackets). */
  messageId: string
  /** Only In-Reply-To, References, List-Unsubscribe, List-Unsubscribe-Post. */
  headers: Record<string, string>
}

const EXTRA_HEADERS = ['In-Reply-To', 'References', 'List-Unsubscribe', 'List-Unsubscribe-Post']

// Printable ASCII without whitespace, quotes, angle brackets, comma and the other RFC 5322
// specials; one `@`; a non-empty local part and domain. Deliberately stricter than RFC 5321.
const ADDRESS_RE = /^[^\s"(),:;<>@[\\\]]+@[^\s"(),:;<>@[\\\]]+$/
const NON_PRINTABLE_ASCII = /[^\x21-\x7e]/

/** A single bare address that is safe to put in a header or an SMTP envelope command. */
export function isSafeAddress(addr: string): boolean {
  return (
    typeof addr === 'string' &&
    addr.length <= 320 &&
    !NON_PRINTABLE_ASCII.test(addr) &&
    ADDRESS_RE.test(addr)
  )
}

function invalid(message: string): MailError {
  return new MailError(message, true)
}

function assertAddress(what: string, addr: string): void {
  if (!isSafeAddress(addr)) throw invalid(`invalid ${what} address`)
}

function assertNoNewline(what: string, value: string): void {
  if (/[\r\n]/.test(value)) throw invalid(`${what} must not contain line breaks`)
}

// ------------------------------------------------------------------ base64

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function base64(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n =
      ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number)
    out += `${B64[n >>> 18]}${B64[(n >>> 12) & 63]}${B64[(n >>> 6) & 63]}${B64[n & 63]}`
  }
  const rest = bytes.length - i
  if (rest === 1) {
    const n = (bytes[i] as number) << 16
    out += `${B64[n >>> 18]}${B64[(n >>> 12) & 63]}==`
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8)
    out += `${B64[n >>> 18]}${B64[(n >>> 12) & 63]}${B64[(n >>> 6) & 63]}=`
  }
  return out
}

const encoder = new TextEncoder()
export const utf8 = (s: string): Uint8Array => encoder.encode(s)

/** Normalizes every line ending (CRLF, lone CR, lone LF) to CRLF. */
export const toCrlf = (s: string): string => s.replace(/\r\n|\r|\n/g, '\r\n')

function base64Lines(text: string): string {
  const b = base64(utf8(toCrlf(text)))
  const lines: string[] = []
  for (let i = 0; i < b.length; i += 76) lines.push(b.slice(i, i + 76))
  return lines.join('\r\n')
}

// ------------------------------------------------------------------ RFC 2047

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/
// "=?UTF-8?B?" + "?=" = 12 chars; 63 left → 15 base64 quads → 45 bytes per encoded-word (≤ 75).
const WORD_BYTES = 45

/** Splits on code points into encoded-words of at most 75 chars; never splits a character. */
function encodedWords(s: string): string[] {
  const words: string[] = []
  let chunk: number[] = []
  for (const ch of s) {
    const b = utf8(ch)
    if (chunk.length + b.length > WORD_BYTES) {
      words.push(`=?UTF-8?B?${base64(Uint8Array.from(chunk))}?=`)
      chunk = []
    }
    chunk.push(...b)
  }
  if (chunk.length || !words.length) words.push(`=?UTF-8?B?${base64(Uint8Array.from(chunk))}?=`)
  return words
}

/** Unstructured text (Subject): raw when plain short ASCII, otherwise folded encoded-words. */
function encodeText(s: string): string {
  if (PRINTABLE_ASCII.test(s) && !s.includes('=?') && s.length <= 900) return s
  return encodedWords(s).join('\r\n ')
}

/** Display name: quoted-string when ASCII, encoded-words otherwise. */
function encodePhrase(s: string): string {
  if (PRINTABLE_ASCII.test(s) && !s.includes('=?') && s.length <= 200) {
    return `"${s.replace(/[\\"]/g, '\\$&')}"`
  }
  return encodedWords(s).join('\r\n ')
}

// ------------------------------------------------------------------ builder

function rfc5322Date(d: Date): string {
  // toUTCString(): "Mon, 07 Dec 2026 09:05:03 GMT"
  return d.toUTCString().replace(/GMT$/, '+0000')
}

function normalizeMessageId(id: string): string {
  const core = id.startsWith('<') && id.endsWith('>') ? id.slice(1, -1) : id
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(core) || NON_PRINTABLE_ASCII.test(core)) {
    throw invalid('invalid Message-ID')
  }
  // One unfolded header line: "Message-ID: <...>" must fit in 998 bytes (ASCII, so chars = bytes).
  if ('Message-ID: '.length + core.length + 2 > 998) throw invalid('Message-ID is too long')
  return `<${core}>`
}

function randomBoundary(): string {
  const b = crypto.getRandomValues(new Uint8Array(16))
  // "=_" cannot occur in base64 content, so the boundary can never collide with a body line.
  return `=_${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`
}

/**
 * Validates everything that ends up in a header (addresses, subject, display name, Message-ID,
 * extra headers) and returns the normalized Message-ID and the canonicalized extra headers.
 * Shared by the MIME builder and the API transports (Resend, Cloudflare), so every provider
 * enforces the same injection rules. Throws a permanent MailError.
 */
export function validateMessage(msg: MailMessage): {
  messageId: string
  headers: [name: string, value: string][]
} {
  assertAddress('from', msg.from.address)
  assertAddress('to', msg.to)
  if (msg.replyTo !== undefined && msg.replyTo !== '') assertAddress('reply-to', msg.replyTo)
  assertNoNewline('subject', msg.subject)
  assertNoNewline('display name', msg.from.name)
  assertNoNewline('Message-ID', msg.messageId)
  const messageId = normalizeMessageId(msg.messageId)
  const headers: [string, string][] = []
  for (const [key, value] of Object.entries(msg.headers)) {
    const canonical = EXTRA_HEADERS.find((h) => h.toLowerCase() === key.toLowerCase())
    if (!canonical) throw invalid(`header not allowed: ${key.replace(/[^\x21-\x7e]/g, '?')}`)
    assertNoNewline(canonical, value)
    if (NON_PRINTABLE_ASCII.test(value.replace(/ /g, ''))) {
      throw invalid(`${canonical} must be printable ASCII`)
    }
    if (canonical.length + 2 + value.length > 998) throw invalid(`${canonical} is too long`)
    headers.push([canonical, value])
  }
  return { messageId, headers }
}

/** Builds the full RFC 5322 message (CRLF line endings) as multipart/alternative text + html. */
export function buildMime(msg: MailMessage, date: Date): string {
  const { messageId, headers } = validateMessage(msg)

  const head: string[] = []
  const add = (name: string, value: string) => head.push(`${name}: ${value}`)
  add('Date', rfc5322Date(date))
  const name = msg.from.name.trim()
  // No display name: the bare address, as the Resend and Cloudflare transports send it.
  add('From', name ? `${encodePhrase(name)} <${msg.from.address}>` : msg.from.address)
  add('To', msg.to)
  if (msg.replyTo) add('Reply-To', msg.replyTo)
  add('Subject', encodeText(msg.subject))
  add('Message-ID', messageId)
  for (const [k, v] of headers) add(k, v)
  const boundary = randomBoundary()
  add('MIME-Version', '1.0')
  add('Content-Type', `multipart/alternative; boundary="${boundary}"`)

  const part = (type: string, body: string) =>
    [
      `--${boundary}`,
      `Content-Type: ${type}; charset=UTF-8`,
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(body),
    ].join('\r\n')

  return [
    head.join('\r\n'),
    '',
    part('text/plain', msg.text),
    part('text/html', msg.html),
    `--${boundary}--`,
    '',
  ].join('\r\n')
}
