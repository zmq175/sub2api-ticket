import { describe, expect, test } from 'vitest'
import { buildMime, isSafeAddress, MailError, type MailMessage } from '../src/mail/message'
import { toSmtpData } from '../src/mail/smtp'

const DATE = new Date(Date.UTC(2026, 11, 7, 9, 5, 3))

function msg(over: Partial<MailMessage> = {}): MailMessage {
  return {
    from: { name: 'Help Desk', address: 'help@example.com' },
    to: 'user@example.org',
    subject: 'Hello',
    text: 'line one\nline two',
    html: '<p>line one</p>',
    messageId: '<0190abcd@tickets.example.com>',
    headers: {},
    ...over,
  }
}

/** Unfolded header block → name (lower) → value. */
function headersOf(raw: string): Map<string, string> {
  const head = raw.slice(0, raw.indexOf('\r\n\r\n'))
  const out = new Map<string, string>()
  for (const line of head.replace(/\r\n[ \t]/g, ' ').split('\r\n')) {
    const i = line.indexOf(':')
    out.set(line.slice(0, i).toLowerCase(), line.slice(i + 1).trim())
  }
  return out
}

function b64decode(s: string): Uint8Array {
  const bin = atob(s.replace(/\s+/g, ''))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

/** Decodes a header value made of RFC 2047 B encoded-words (whitespace between words ignored). */
function decodeWords(v: string): string {
  const words = v.trim().split(/\s+/)
  const bytes: number[] = []
  for (const w of words) {
    const m = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=$/.exec(w)
    if (!m) throw new Error(`not an encoded-word: ${w}`)
    bytes.push(...b64decode(m[1] as string))
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(new Uint8Array(bytes))
}

function parts(raw: string): { headers: Map<string, string>; body: string }[] {
  const ct = headersOf(raw).get('content-type') ?? ''
  const boundary = /boundary="([^"]+)"/.exec(ct)?.[1] as string
  const body = raw.slice(raw.indexOf('\r\n\r\n') + 4)
  const segs = body.split(`--${boundary}`)
  expect(segs.at(-1)?.startsWith('--')).toBe(true)
  return segs.slice(1, -1).map((s) => {
    const p = s.replace(/^\r\n/, '')
    return { headers: headersOf(p), body: p.slice(p.indexOf('\r\n\r\n') + 4) }
  })
}

describe('isSafeAddress', () => {
  test('accepts plain addresses, rejects injection characters', () => {
    expect(isSafeAddress('a.b+c@example.com')).toBe(true)
    for (const bad of [
      'a@b.com\r\nBcc: x@evil',
      'a@b.com\n',
      'a@b.com\r',
      '<a@b.com>',
      'a@b.com>',
      'a@b.com,c@d.com',
      'a b@c.com',
      'no-at-sign',
      '',
      '@b.com',
      'a@',
    ]) {
      expect(isSafeAddress(bad), JSON.stringify(bad)).toBe(false)
    }
  })
})

describe('buildMime', () => {
  test('headers are injection-safe and encoded', () => {
    // CR/LF in a header value is refused; no Bcc header can ever be produced.
    for (const over of [
      { subject: 'Hi\r\nBcc: x@evil' },
      { subject: 'Hi\nBcc: x@evil' },
      { from: { name: 'Eve\r\nBcc: x@evil', address: 'help@example.com' } },
      { to: 'user@example.org\r\nBcc: x@evil' },
      { replyTo: 'r@example.org\r\nBcc: x@evil' },
      { headers: { 'In-Reply-To': '<t@x>\r\nBcc: x@evil' } },
      { messageId: '<a@b>\r\nBcc: x@evil' },
    ] satisfies Partial<MailMessage>[]) {
      let out = ''
      try {
        out = buildMime(msg(over), DATE)
      } catch (e) {
        expect(e).toBeInstanceOf(MailError)
        expect((e as MailError).permanent).toBe(true)
      }
      expect(out).not.toMatch(/^Bcc:/im)
    }
    // Unsafe addresses and headers outside the allowlist are refused.
    expect(() => buildMime(msg({ to: 'a@b.com,c@d.com' }), DATE)).toThrow(MailError)
    expect(() => buildMime(msg({ from: { name: '', address: '<x@y>' } }), DATE)).toThrow(MailError)
    expect(() => buildMime(msg({ headers: { Bcc: 'x@evil' } }), DATE)).toThrow(MailError)

    // Chinese and emoji subject round-trips through RFC 2047 encoded-words of <= 75 chars.
    const subject = `工单 #42 已回复：请查看最新进展 🎉🚀 ${'很长的主题'.repeat(12)}`
    const raw = buildMime(msg({ subject }), DATE)
    const folded = raw.slice(0, raw.indexOf('\r\n\r\n'))
    const subjLines = /^Subject:.*(\r\n[ \t].*)*/m.exec(folded)?.[0] as string
    for (const w of subjLines.match(/=\?[^?]+\?B\?[^?]*\?=/g) ?? []) {
      expect(w.length).toBeLessThanOrEqual(75)
    }
    expect(decodeWords(headersOf(raw).get('subject') as string)).toBe(subject)

    // ASCII subject stays readable.
    expect(headersOf(buildMime(msg({ subject: 'Ticket #7 updated' }), DATE)).get('subject')).toBe(
      'Ticket #7 updated',
    )

    // Display names: quotes are escaped inside a quoted-string; non-ASCII is encoded.
    const q = headersOf(
      buildMime(msg({ from: { name: 'Ann "The" O\'Neil', address: 'a@x.com' } }), DATE),
    )
    expect(q.get('from')).toBe('"Ann \\"The\\" O\'Neil" <a@x.com>')
    const zh = headersOf(buildMime(msg({ from: { name: '工单中心', address: 'a@x.com' } }), DATE))
    const from = zh.get('from') as string
    expect(from.endsWith(' <a@x.com>')).toBe(true)
    expect(decodeWords(from.slice(0, -' <a@x.com>'.length))).toBe('工单中心')
    // No display name → bare angle address.
    expect(
      headersOf(buildMime(msg({ from: { name: '', address: 'a@x.com' } }), DATE)).get('from'),
    ).toBe('<a@x.com>')

    // Every line <= 998 bytes, even with a huge body; all line endings are CRLF.
    const big = buildMime(msg({ text: 'x'.repeat(5000), html: `<p>${'é'.repeat(4000)}</p>` }), DATE)
    expect(big.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/)
    for (const line of big.split('\r\n')) {
      expect(new TextEncoder().encode(line).byteLength).toBeLessThanOrEqual(998)
    }
  })

  test('Message-ID is bounded to one 998-byte header line and has no line breaks', () => {
    const long = `<${'a'.repeat(1000)}@tickets.example.com>`
    expect(() => buildMime(msg({ messageId: long }), DATE)).toThrow(MailError)
    for (const messageId of ['<a@b>\r\nBcc: x@evil', '<a@b>\n', 'a\r@b']) {
      expect(() => buildMime(msg({ messageId }), DATE)).toThrow(MailError)
    }
    // Exactly at the limit is fine: "Message-ID: " (12) + 986 = 998.
    const core = `${'a'.repeat(986 - 2 - '@tickets.example.com'.length)}@tickets.example.com`
    const raw = buildMime(msg({ messageId: `<${core}>` }), DATE)
    const line = raw.split('\r\n').find((l) => l.startsWith('Message-ID:')) as string
    expect(line.length).toBe(998)
    expect(() => buildMime(msg({ messageId: `<a${core}>` }), DATE)).toThrow(
      /Message-ID is too long/,
    )
  })

  test('required headers, threading headers and multipart/alternative body', () => {
    const text = 'Hello 你好\nsecond line\r\n.dot line'
    const html = '<p>Hello 你好</p>\n<p>😀</p>'
    const raw = buildMime(
      msg({
        text,
        html,
        replyTo: 'support@example.com',
        headers: {
          'In-Reply-To': '<ticket-1@tickets.example.com>',
          References: '<ticket-1@tickets.example.com>',
          'List-Unsubscribe': '<https://tickets.example.com/unsubscribe?t=abc>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
      DATE,
    )
    const h = headersOf(raw)
    expect(h.get('date')).toBe('Mon, 07 Dec 2026 09:05:03 +0000')
    expect(h.get('message-id')).toBe('<0190abcd@tickets.example.com>')
    expect(h.get('mime-version')).toBe('1.0')
    expect(h.get('to')).toBe('user@example.org')
    expect(h.get('reply-to')).toBe('support@example.com')
    expect(h.get('in-reply-to')).toBe('<ticket-1@tickets.example.com>')
    expect(h.get('references')).toBe('<ticket-1@tickets.example.com>')
    expect(h.get('list-unsubscribe')).toBe('<https://tickets.example.com/unsubscribe?t=abc>')
    expect(h.get('list-unsubscribe-post')).toBe('List-Unsubscribe=One-Click')
    expect(h.get('content-type')).toMatch(/^multipart\/alternative; boundary="[^"]+"$/)

    const ps = parts(raw)
    expect(ps).toHaveLength(2)
    const [tp, hp] = ps as [(typeof ps)[0], (typeof ps)[0]]
    expect(tp.headers.get('content-type')).toBe('text/plain; charset=UTF-8')
    expect(hp.headers.get('content-type')).toBe('text/html; charset=UTF-8')
    for (const p of ps) {
      expect(p.headers.get('content-transfer-encoding')).toBe('base64')
      const lines = p.body.split('\r\n').filter(Boolean)
      for (const l of lines.slice(0, -1)) expect(l.length).toBe(76)
      expect((lines.at(-1) as string).length).toBeLessThanOrEqual(76)
    }
    const dec = (s: string) => new TextDecoder().decode(b64decode(s))
    expect(dec(tp.body)).toBe('Hello 你好\r\nsecond line\r\n.dot line')
    expect(dec(hp.body)).toBe('<p>Hello 你好</p>\r\n<p>😀</p>')

    // A bare message id is wrapped in angle brackets.
    expect(headersOf(buildMime(msg({ messageId: 'x1@h.example' }), DATE)).get('message-id')).toBe(
      '<x1@h.example>',
    )
  })

  test('boundary is random per message', () => {
    const b = (raw: string) => /boundary="([^"]+)"/.exec(raw)?.[1]
    expect(b(buildMime(msg(), DATE))).not.toBe(b(buildMime(msg(), DATE)))
  })
})

describe('toSmtpData', () => {
  test('dot-stuffs lines starting with a dot', () => {
    expect(toSmtpData('.a\n..b\nc\r\n.')).toBe('..a\r\n...b\r\nc\r\n..\r\n.\r\n')
    expect(toSmtpData('hello\r\nworld\r\n')).toBe('hello\r\nworld\r\n.\r\n')
    expect(toSmtpData('a\rb')).toBe('a\r\nb\r\n.\r\n')
  })
})
