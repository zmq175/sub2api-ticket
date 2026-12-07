// In-process SMTP sink for the e2e email flow. smtp-server on 127.0.0.1:2525 (plain, any AUTH
// accepted) stores every message in memory; an HTTP side door on 127.0.0.1:2580 exposes them:
//   GET    /messages?to=<address>  → JSON array (oldest first), optionally filtered by recipient
//   DELETE /messages               → clears the store
// Parsing is deliberately small: it understands what packages/server/src/mail/message.ts emits
// (RFC 2047 B/Q encoded-words, multipart/alternative, base64 / quoted-printable / 7bit parts).
import { createServer } from 'node:http'
import { SMTPServer } from 'smtp-server'

const SMTP_PORT = Number(process.env.SINK_SMTP_PORT ?? 2525)
const HTTP_PORT = Number(process.env.SINK_HTTP_PORT ?? 2580)
const HOST = '127.0.0.1'

export interface SinkMessage {
  /** Envelope sender and recipients (MAIL FROM / RCPT TO). */
  envelope: { from: string | null; to: string[] }
  /** Decoded Subject. */
  subject: string
  /** Header names lower-cased, folded lines joined, values raw (except Subject). */
  headers: Record<string, string>
  text: string
  html: string
  receivedAt: number
}

/** Decodes RFC 2047 encoded-words; whitespace between two adjacent encoded-words is dropped. */
export function decodeWords(value: string): string {
  const WORD = /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g
  const joined = value.replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, '$1')
  return joined.replace(WORD, (_m, charset: string, enc: string, data: string) => {
    const bytes =
      enc.toUpperCase() === 'B'
        ? Buffer.from(data, 'base64')
        : Buffer.from(
            data
              .replace(/_/g, ' ')
              .replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) =>
                String.fromCharCode(parseInt(h, 16)),
              ),
            'latin1',
          )
    return new TextDecoder(charset.toLowerCase()).decode(bytes)
  })
}

function splitHead(raw: string): { head: Record<string, string>; body: string } {
  const at = raw.indexOf('\r\n\r\n')
  const headText = at < 0 ? raw : raw.slice(0, at)
  const body = at < 0 ? '' : raw.slice(at + 4)
  const head: Record<string, string> = {}
  for (const line of headText.replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const i = line.indexOf(':')
    if (i > 0) head[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  return { head, body }
}

function param(contentType: string, name: string): string | null {
  const m = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(contentType)
  return m ? (m[1] ?? m[2] ?? null) : null
}

function decodeBody(body: string, head: Record<string, string>): string {
  const enc = (head['content-transfer-encoding'] ?? '7bit').toLowerCase()
  const charset = param(head['content-type'] ?? '', 'charset') ?? 'utf-8'
  let bytes: Buffer
  if (enc === 'base64') bytes = Buffer.from(body.replace(/\s+/g, ''), 'base64')
  else if (enc === 'quoted-printable') {
    bytes = Buffer.from(
      body
        .replace(/=\r\n/g, '')
        .replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16))),
      'latin1',
    )
  } else bytes = Buffer.from(body, 'utf8')
  return new TextDecoder(charset.toLowerCase()).decode(bytes).replace(/\r\n/g, '\n')
}

/** Collects the text/plain and text/html leaves of a (possibly nested) MIME entity. */
function leaves(raw: string, out: { text: string; html: string }) {
  const { head, body } = splitHead(raw)
  const type = head['content-type'] ?? 'text/plain'
  if (/^multipart\//i.test(type)) {
    const boundary = param(type, 'boundary')
    if (!boundary) return
    const parts = body.split(`--${boundary}`)
    // [preamble, part1, ..., "--" epilogue]
    for (const p of parts.slice(1)) {
      if (p.startsWith('--')) break
      leaves(p.replace(/^\r\n/, '').replace(/\r\n$/, ''), out)
    }
    return
  }
  if (/^text\/html/i.test(type)) out.html ||= decodeBody(body, head)
  else if (/^text\/plain/i.test(type)) out.text ||= decodeBody(body, head)
}

export function parseMessage(raw: string): Omit<SinkMessage, 'envelope' | 'receivedAt'> {
  const normalized = raw.replace(/\r?\n/g, '\r\n')
  const { head } = splitHead(normalized)
  const out = { text: '', html: '' }
  leaves(normalized, out)
  return { subject: decodeWords(head.subject ?? ''), headers: head, ...out }
}

const store: SinkMessage[] = []

const smtp = new SMTPServer({
  logger: false,
  secure: false,
  hideSTARTTLS: true,
  authOptional: true,
  allowInsecureAuth: true,
  disableReverseLookup: true,
  authMethods: ['PLAIN', 'LOGIN'],
  onAuth(auth, _session, cb) {
    cb(null, { user: auth.username || 'any' })
  },
  onData(stream, session, cb) {
    const chunks: Buffer[] = []
    stream.on('data', (c: Buffer) => chunks.push(c))
    stream.on('end', () => {
      try {
        store.push({
          envelope: {
            from: session.envelope.mailFrom ? session.envelope.mailFrom.address : null,
            to: session.envelope.rcptTo.map((r) => r.address),
          },
          ...parseMessage(Buffer.concat(chunks).toString('utf8')),
          receivedAt: Date.now(),
        })
        cb()
      } catch (e) {
        cb(e as Error)
      }
    })
  },
})
smtp.on('error', (e) => console.error('smtp sink error', e))

const http = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${HTTP_PORT}`)
  if (url.pathname !== '/messages') {
    res.writeHead(404).end()
    return
  }
  if (req.method === 'DELETE') {
    store.length = 0
    res.writeHead(204).end()
    return
  }
  if (req.method !== 'GET') {
    res.writeHead(405).end()
    return
  }
  const to = url.searchParams.get('to')?.toLowerCase()
  const list = to ? store.filter((m) => m.envelope.to.some((a) => a.toLowerCase() === to)) : store
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(list))
})

smtp.listen(SMTP_PORT, HOST, () => {
  http.listen(HTTP_PORT, HOST, () => {
    console.log(`smtp sink on ${HOST}:${SMTP_PORT}, http on ${HOST}:${HTTP_PORT}`)
  })
})
