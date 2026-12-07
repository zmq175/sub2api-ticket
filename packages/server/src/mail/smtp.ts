// Minimal SMTP submission client (RFC 5321 + STARTTLS + AUTH PLAIN/LOGIN) over an abstract socket.
// Workers-safe: no node:* imports, no Buffer. The socket comes from socket-node.ts (Node) or
// socket-worker.ts (Workers).
import { base64, deadlineText, isSafeAddress, MailError, toCrlf, utf8 } from './message'

export type SmtpSecure = 'tls' | 'starttls' | 'none'

export interface SmtpSocket {
  /** Next chunk of bytes, or null on EOF. */
  read(): Promise<Uint8Array | null>
  write(b: Uint8Array): Promise<void>
  /** Upgrades the connection in place; the returned socket replaces this one. */
  startTls(): Promise<SmtpSocket>
  close(): Promise<void>
}

export type SmtpConnect = (o: {
  host: string
  port: number
  secure: SmtpSecure
}) => Promise<SmtpSocket>

export interface SmtpSendConfig {
  host: string
  port: number
  secure: SmtpSecure
  username: string
  password: string
  heloName: string
}

/** SMTP failure. `code` is the server's reply code when there was one. `config`: the failure is
 *  about the server or the account (connect, greeting, EHLO, STARTTLS/TLS, AUTH, the configured
 *  sender), not about this message (see MailErrorKind). */
export class SmtpError extends MailError {
  readonly code: number | null
  constructor(
    message: string,
    code: number | null,
    permanent: boolean,
    config = false,
    publicMessage?: string,
  ) {
    super(message, permanent, { config, publicMessage })
    this.name = 'SmtpError'
    this.code = code
  }
}

/** The same error, marked as a configuration (session-level) failure. */
function asConfig(e: SmtpError): SmtpError {
  return e.kind === 'config'
    ? e
    : new SmtpError(e.message, e.code, e.permanent, true, e.publicMessage)
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_LINE = 4096
const MAX_REPLY_LINES = 200
const MAX_TEXT = 500

/** Normalizes line endings to CRLF, dot-stuffs, and appends the end-of-data marker. */
export function toSmtpData(raw: string): string {
  let s = toCrlf(raw)
  if (!s.endsWith('\r\n')) s += '\r\n'
  s = s.replace(/^\./gm, '..')
  return `${s}.\r\n`
}

interface Reply {
  code: number
  lines: string[]
}

const replyText = (r: Reply) => {
  const t = `${r.code} ${r.lines.join(' ')}`.trim()
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t
}

function timeoutError(what: string): SmtpError {
  return new SmtpError(`timed out waiting for ${what}`, null, false)
}

/** Races `p` against a timer; a late settlement of `p` is swallowed. `what` names the step
 *  for the default timeout error, or builds the error itself. */
async function withTimeout<T>(p: Promise<T>, ms: number, what: string | (() => Error)): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  p.catch(() => {})
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(typeof what === 'string' ? timeoutError(what) : what()), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const decoder = new TextDecoder()

/** Applies the per-step timeout (capped by the overall deadline) to one socket operation. */
type Step = <T>(p: Promise<T>, what: string) => Promise<T>

/** Buffers socket bytes and parses (multi-line) replies split on CRLF. */
class ReplyReader {
  private buf = new Uint8Array(0)
  constructor(
    private sock: SmtpSocket,
    private readonly step: Step,
  ) {}

  /** Switches to the upgraded socket. Bytes received before the upgrade are dropped on purpose:
   *  a server must not pipeline after STARTTLS's 220, and accepting them would let a plaintext
   *  attacker inject replies into the TLS session (CVE-2011-0411 class). */
  upgrade(sock: SmtpSocket): void {
    this.sock = sock
    this.buf = new Uint8Array(0)
  }

  private async line(): Promise<string> {
    for (;;) {
      for (let i = 0; i + 1 < this.buf.length; i++) {
        if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
          const line = decoder.decode(this.buf.subarray(0, i))
          this.buf = this.buf.slice(i + 2)
          return line
        }
      }
      if (this.buf.length > MAX_LINE) throw new SmtpError('reply line too long', null, false)
      const chunk = await this.step(this.sock.read(), 'the server reply')
      if (chunk === null) throw new SmtpError('connection closed by the server', null, false)
      const next = new Uint8Array(this.buf.length + chunk.length)
      next.set(this.buf)
      next.set(chunk, this.buf.length)
      this.buf = next
    }
  }

  async reply(): Promise<Reply> {
    const lines: string[] = []
    let code: number | null = null
    for (;;) {
      const line = await this.line()
      const m = /^(\d{3})(?:([ -])(.*))?$/.exec(line)
      const c = m ? Number(m[1]) : Number.NaN
      if (!m || (code !== null && c !== code) || c < 200 || c > 599) {
        throw new SmtpError('malformed reply from the server', null, false)
      }
      code = c
      lines.push(m[3] ?? '')
      if (m[2] !== '-') return { code, lines }
      if (lines.length >= MAX_REPLY_LINES) {
        throw new SmtpError('malformed reply from the server', null, false)
      }
    }
  }
}

interface Capabilities {
  starttls: boolean
  auth: Set<string>
}

function parseEhlo(r: Reply): Capabilities {
  const caps: Capabilities = { starttls: false, auth: new Set() }
  for (const line of r.lines.slice(1)) {
    const [kw = '', ...args] = line
      .trim()
      .toUpperCase()
      .split(/[\s=]+/)
    if (kw === 'STARTTLS') caps.starttls = true
    if (kw === 'AUTH') for (const a of args) caps.auth.add(a)
  }
  return caps
}

/** `what (code text)`; the public message keeps only the code (the text is the server's). */
const failed = (what: string, r: Reply) =>
  new SmtpError(`${what} (${replyText(r)})`, r.code, r.code >= 500, false, `${what} (${r.code})`)

/**
 * Delivers one message. Throws SmtpError (a MailError): 5xx → permanent; 4xx, connection
 * failures, timeouts and protocol errors → transient. Anything that fails before MAIL FROM
 * (connect, greeting, EHLO, STARTTLS/TLS, AUTH, local checks of the configured sender, HELO name
 * and credentials) is also marked `config`: it would fail for every message alike. Messages never
 * contain credentials.
 */
export async function smtpSend(
  connect: SmtpConnect,
  cfg: SmtpSendConfig,
  envelope: { from: string; to: string },
  raw: string,
  opts: {
    /** Per step (connect, each reply, each write, TLS handshake). Default 30 s. */
    timeoutMs?: number
    /** Overall budget for the whole conversation. When it fires the pending step is abandoned,
     *  the socket is closed and a transient `timed out after Ns` SmtpError is thrown. */
    deadlineMs?: number
  } = {},
): Promise<{ response: string }> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const deadlineMs = opts.deadlineMs
  const deadlineAt = deadlineMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + deadlineMs
  const deadlineError = () => new SmtpError(deadlineText(deadlineMs ?? 0), null, false)
  /** Per-step timeout, capped by the time left before the overall deadline. */
  const step: Step = (p, what) => {
    const left = deadlineAt - Date.now()
    return left < timeoutMs
      ? withTimeout(p, Math.max(0, left), deadlineError)
      : withTimeout(p, timeoutMs, what)
  }

  // Everything that can be rejected locally is rejected before any network I/O.
  if (!isSafeAddress(envelope.to)) throw new SmtpError('invalid recipient address', null, true)
  if (!isSafeAddress(envelope.from)) {
    throw new SmtpError('invalid sender address', null, true, true)
  }
  if (!/^[\x21-\x7e]{1,255}$/.test(cfg.heloName))
    throw new SmtpError('invalid HELO name', null, true, true)
  if (/[\0\r\n]/.test(cfg.username) || cfg.password.includes('\0')) {
    throw new SmtpError('username or password contains invalid characters', null, true, true)
  }
  const data = utf8(toSmtpData(raw))

  // Secrets that must never appear in an error message, even if the server echoes them.
  const secrets: string[] = []
  const redact = (e: unknown): never => {
    if (!(e instanceof SmtpError)) throw e
    const clean = (text: string) => {
      let out = text
      for (const s of secrets) if (s) out = out.split(s).join('***')
      return out
    }
    const msg = clean(e.message)
    if (msg === e.message) throw e
    throw new SmtpError(msg, e.code, e.permanent, e.kind === 'config', clean(e.publicMessage))
  }

  const pending = connect({ host: cfg.host, port: cfg.port, secure: cfg.secure })
  let sock: SmtpSocket
  try {
    sock = await step(pending, 'the connection')
  } catch (e) {
    // A connection that completes after the timeout is closed rather than leaked.
    pending.then((s) => s.close()).catch(() => {})
    if (e instanceof SmtpError) throw asConfig(e)
    throw new SmtpError(
      `connection failed: ${(e as Error)?.message ?? String(e)}`,
      null,
      false,
      true,
    )
  }

  const reader = new ReplyReader(sock, step)
  const write = async (line: string | Uint8Array) => {
    const bytes = typeof line === 'string' ? utf8(`${line}\r\n`) : line
    try {
      await step(sock.write(bytes), 'the write to complete')
    } catch (e) {
      if (e instanceof SmtpError) throw e
      throw new SmtpError(`connection lost: ${(e as Error)?.message ?? String(e)}`, null, false)
    }
  }
  const read = async () => {
    try {
      return await reader.reply()
    } catch (e) {
      if (e instanceof SmtpError) throw e
      throw new SmtpError(`connection lost: ${(e as Error)?.message ?? String(e)}`, null, false)
    }
  }
  /** Sends `line`, reads the reply, and fails unless the code is one of `expect`. */
  const command = async (line: string, expect: number[], what: string) => {
    await write(line)
    const r = await read()
    if (!expect.includes(r.code)) throw failed(what, r)
    return r
  }
  const ehlo = async (): Promise<Capabilities> => {
    await write(`EHLO ${cfg.heloName}`)
    const r = await read()
    if (r.code === 250) return parseEhlo(r)
    // HELO fallback only when nothing needs extensions (no STARTTLS, no AUTH).
    if (r.code >= 500 && cfg.secure !== 'starttls' && !cfg.username) {
      await command(`HELO ${cfg.heloName}`, [250], 'HELO rejected')
      return { starttls: false, auth: new Set() }
    }
    throw failed('EHLO rejected', r)
  }

  /** Until MAIL FROM every failure is about the server or the account (see the doc above). */
  let session = true
  try {
    const greeting = await read()
    if (greeting.code !== 220) throw failed('server refused the connection', greeting)
    let caps = await ehlo()

    if (cfg.secure === 'starttls') {
      // No fallback to plaintext: without STARTTLS nothing (AUTH, MAIL) is ever sent.
      if (!caps.starttls) throw new SmtpError('server does not offer STARTTLS', null, true)
      await command('STARTTLS', [220], 'STARTTLS rejected')
      const plain = sock
      const upgrading = (async () => plain.startTls())()
      try {
        sock = await step(upgrading, 'the TLS handshake')
      } catch (e) {
        // An upgrade that completes after the timeout is closed rather than leaked (the
        // plaintext socket is closed in `finally`).
        upgrading.then((s) => s.close()).catch(() => {})
        if (e instanceof SmtpError) throw e
        throw new SmtpError(
          `TLS handshake failed: ${(e as Error)?.message ?? String(e)}`,
          null,
          false,
        )
      }
      reader.upgrade(sock)
      caps = await ehlo()
    }

    if (cfg.username) {
      const user = base64(utf8(cfg.username))
      const pass = base64(utf8(cfg.password))
      const plain = base64(utf8(`\0${cfg.username}\0${cfg.password}`))
      secrets.push(cfg.password, pass, plain)
      const authFailed = (r: Reply) => failed('authentication failed', r)
      if (caps.auth.has('PLAIN')) {
        await write(`AUTH PLAIN ${plain}`)
        const r = await read()
        if (r.code !== 235) throw authFailed(r)
      } else if (caps.auth.has('LOGIN')) {
        await write('AUTH LOGIN')
        let r = await read()
        if (r.code !== 334) throw authFailed(r)
        await write(user)
        r = await read()
        if (r.code !== 334) throw authFailed(r)
        await write(pass)
        r = await read()
        if (r.code !== 235) throw authFailed(r)
      } else {
        throw new SmtpError('server offers neither AUTH PLAIN nor AUTH LOGIN', null, true)
      }
    }

    session = false
    await command(`MAIL FROM:<${envelope.from}>`, [250], 'sender rejected')
    await command(`RCPT TO:<${envelope.to}>`, [250, 251], 'recipient rejected')
    await command('DATA', [354], 'DATA rejected')
    await write(data)
    const done = await read()
    if (done.code !== 250) throw failed('message rejected', done)

    // Best effort: the message is accepted whatever happens to QUIT.
    try {
      await write('QUIT')
      await withTimeout(reader.reply(), Math.min(timeoutMs, 5_000), 'QUIT')
    } catch {}
    return { response: replyText(done) }
  } catch (e) {
    return redact(session && e instanceof SmtpError ? asConfig(e) : e)
  } finally {
    // Closing quietly: never let a hung close or its error mask the outcome.
    const s = sock
    await withTimeout(s.close(), 1_000, 'close').catch(() => {})
  }
}
