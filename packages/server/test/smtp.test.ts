import { type AddressInfo, createServer, type Server } from 'node:net'
import { generate } from 'selfsigned'
import { SMTPServer, type SMTPServerOptions } from 'smtp-server'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { MailError } from '../src/mail/message'
import {
  type SmtpConnect,
  SmtpError,
  type SmtpSecure,
  type SmtpSocket,
  smtpSend,
} from '../src/mail/smtp'
import { connectNode, createNodeConnect } from '../src/mail/socket-node'

const PASS = 'S3cr3t-p@ss-🔑'
const USER = 'mailer@example.com'
const RAW = [
  'From: <help@example.com>',
  'To: <user@example.org>',
  'Subject: hi',
  '',
  'first line',
  '.leading dot',
  '..two dots',
  '.',
  'last line',
].join('\r\n')

let tlsKey = ''
let tlsCert = ''
beforeAll(async () => {
  const pems = await generate([{ name: 'commonName', value: 'localhost' }], {
    keyType: 'ec',
    curve: 'P-256',
    notAfterDate: new Date(Date.now() + 86_400_000),
    extensions: [
      { name: 'basicConstraints', cA: true },
      { name: 'keyUsage', digitalSignature: true, keyCertSign: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 7, ip: '127.0.0.1' },
        ],
      },
    ],
  })
  tlsKey = pems.private
  tlsCert = pems.cert
})

interface Received {
  auths: { method: string; username?: string; password?: string | null; secure: boolean }[]
  mails: { from: string | null; to: string[]; body: string; secure: boolean }[]
  commandsBeforeTls: number
}

const servers: { close: () => Promise<void> }[] = []
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()))
})

async function startServer(
  opts: Partial<SMTPServerOptions> = {},
): Promise<{ port: number; rec: Received }> {
  const rec: Received = { auths: [], mails: [], commandsBeforeTls: 0 }
  const server = new SMTPServer({
    logger: false,
    disableReverseLookup: true,
    key: tlsKey,
    cert: tlsCert,
    authMethods: ['PLAIN', 'LOGIN'],
    onAuth(auth, session, cb) {
      rec.auths.push({
        method: auth.method,
        username: auth.username,
        password: auth.password,
        secure: session.secure,
      })
      if (auth.username === USER && auth.password === PASS) return cb(null, { user: USER })
      // Hostile/sloppy servers may echo the credentials back: the client must redact them.
      const err = Object.assign(new Error(`Invalid login ${auth.username}/${auth.password}`), {
        responseCode: 535,
      })
      cb(err)
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = []
      stream.on('data', (c: Buffer) => chunks.push(c))
      stream.on('end', () => {
        rec.mails.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : null,
          to: session.envelope.rcptTo.map((r) => r.address),
          body: Buffer.concat(chunks).toString('utf8'),
          secure: session.secure,
        })
        cb()
      })
    },
    ...opts,
  })
  // Client-side aborts (e.g. a rejected certificate) surface as server errors: expected here.
  server.on('error', () => {})
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = ((server as unknown as { server: Server }).server.address() as AddressInfo).port
  servers.push({ close: () => new Promise<void>((r) => server.close(() => r())) })
  return { port, rec }
}

const testConnect = () => createNodeConnect({ ca: tlsCert })
const cfg = (port: number, secure: SmtpSecure, over: Partial<{ username: string }> = {}) => ({
  host: '127.0.0.1',
  port,
  secure,
  username: USER,
  password: PASS,
  heloName: 'tickets.example.com',
  ...over,
})
const ENV = { from: 'help@example.com', to: 'user@example.org' }

async function failure(p: Promise<unknown>): Promise<SmtpError> {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(SmtpError)
    expect(e).toBeInstanceOf(MailError)
    return e as SmtpError
  }
  throw new Error('expected smtpSend to fail')
}

describe('smtpSend against smtp-server', { timeout: 15_000 }, () => {
  test('plain + AUTH PLAIN delivers', async () => {
    const { port, rec } = await startServer({ allowInsecureAuth: true, hideSTARTTLS: true })
    const res = await smtpSend(testConnect(), cfg(port, 'none'), ENV, RAW)
    expect(res.response).toMatch(/^250\b/)
    expect(rec.auths).toEqual([{ method: 'PLAIN', username: USER, password: PASS, secure: false }])
    expect(rec.mails).toHaveLength(1)
    const m = rec.mails[0] as Received['mails'][0]
    expect(m.from).toBe('help@example.com')
    expect(m.to).toEqual(['user@example.org'])
    // Dot-stuffing is undone by the server: the body arrives byte-for-byte.
    expect(m.body).toBe(`${RAW}\r\n`)
  })

  test('no username → no AUTH', async () => {
    const { port, rec } = await startServer({ authOptional: true, hideSTARTTLS: true })
    await smtpSend(testConnect(), cfg(port, 'none', { username: '' }), ENV, RAW)
    expect(rec.auths).toEqual([])
    expect(rec.mails).toHaveLength(1)
  })

  test('starttls upgrades before auth', async () => {
    const { port, rec } = await startServer()
    await smtpSend(testConnect(), cfg(port, 'starttls'), ENV, RAW)
    expect(rec.auths).toHaveLength(1)
    expect(rec.auths[0]?.secure).toBe(true)
    expect(rec.mails).toHaveLength(1)
    expect(rec.mails[0]?.secure).toBe(true)
  })

  test('implicit tls', async () => {
    const { port, rec } = await startServer({ secure: true })
    await smtpSend(testConnect(), cfg(port, 'tls'), ENV, RAW)
    expect(rec.auths[0]?.secure).toBe(true)
    expect(rec.mails[0]?.secure).toBe(true)
    expect(rec.mails[0]?.body).toBe(`${RAW}\r\n`)
  })

  test('certificates are verified by default', async () => {
    const { port, rec } = await startServer({ secure: true })
    const e = await failure(smtpSend(connectNode, cfg(port, 'tls'), ENV, RAW))
    expect(e.permanent).toBe(false)
    expect(e.code).toBeNull()
    expect(e.message).toMatch(/certificate/i)
    expect(rec.auths).toEqual([])
  })

  test('refuses when STARTTLS is not offered', async () => {
    const { port, rec } = await startServer({
      allowInsecureAuth: true,
      disabledCommands: ['STARTTLS'],
    })
    const e = await failure(smtpSend(testConnect(), cfg(port, 'starttls'), ENV, RAW))
    expect(e.message).toMatch(/STARTTLS/)
    expect(rec.auths).toEqual([])
    expect(rec.mails).toEqual([])
  })

  test('550 is permanent', async () => {
    const { port } = await startServer({
      allowInsecureAuth: true,
      hideSTARTTLS: true,
      onRcptTo(_a, _s, cb) {
        cb(Object.assign(new Error('No such user here'), { responseCode: 550 }))
      },
    })
    const e = await failure(smtpSend(testConnect(), cfg(port, 'none'), ENV, RAW))
    expect(e.code).toBe(550)
    expect(e.permanent).toBe(true)
    expect(e.message).toContain('No such user here')
  })

  test('451 is transient', async () => {
    const { port } = await startServer({
      allowInsecureAuth: true,
      hideSTARTTLS: true,
      onMailFrom(_a, _s, cb) {
        cb(Object.assign(new Error('Try again later'), { responseCode: 451 }))
      },
    })
    const e = await failure(smtpSend(testConnect(), cfg(port, 'none'), ENV, RAW))
    expect(e.code).toBe(451)
    expect(e.permanent).toBe(false)
    expect(e.message).toContain('Try again later')
  })

  test('connection refused is transient', async () => {
    const probe = createServer()
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>((r) => probe.close(() => r()))
    const e = await failure(smtpSend(testConnect(), cfg(port, 'none'), ENV, RAW))
    expect(e.code).toBeNull()
    expect(e.permanent).toBe(false)
  })

  test('timeout is transient', async () => {
    // Accepts the TCP connection but never sends a greeting.
    const sockets: import('node:net').Socket[] = []
    const silent = createServer((s) => sockets.push(s))
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r))
    const port = (silent.address() as AddressInfo).port
    const started = Date.now()
    const e = await failure(
      smtpSend(testConnect(), cfg(port, 'none'), ENV, RAW, { timeoutMs: 200 }),
    )
    expect(Date.now() - started).toBeLessThan(5000)
    expect(e.code).toBeNull()
    expect(e.permanent).toBe(false)
    expect(e.message).toMatch(/tim(ed|e) ?out/i)
    for (const s of sockets) s.destroy()
    await new Promise<void>((r) => silent.close(() => r()))
  })

  test('overall deadline closes the socket of a tarpitting server', async () => {
    // Every reply arrives just under the 200 ms per-step timeout; the 500 ms deadline must win.
    let serverClosed = false
    let closedAt = 0
    const tarpit = createServer((s) => {
      const later = (line: string) => setTimeout(() => s.writable && s.write(line), 150)
      later('220 slow ESMTP\r\n')
      let buf = ''
      s.on('data', (c) => {
        buf += c.toString('utf8')
        for (let nl = buf.indexOf('\r\n'); nl >= 0; nl = buf.indexOf('\r\n')) {
          const cmd = buf.slice(0, nl)
          buf = buf.slice(nl + 2)
          later(cmd === 'DATA' ? '354 go\r\n' : '250 ok\r\n')
        }
      })
      s.on('error', () => {})
      s.on('close', () => {
        serverClosed = true
        closedAt = Date.now()
      })
    })
    await new Promise<void>((r) => tarpit.listen(0, '127.0.0.1', r))
    const port = (tarpit.address() as AddressInfo).port
    const started = Date.now()
    const e = await failure(
      smtpSend(testConnect(), cfg(port, 'none', { username: '' }), ENV, RAW, {
        timeoutMs: 200,
        deadlineMs: 500,
      }),
    )
    const elapsed = Date.now() - started
    expect(e.permanent).toBe(false)
    expect(e.code).toBeNull()
    expect(e.message).toBe('timed out after 0.5s')
    expect(elapsed).toBeGreaterThanOrEqual(450)
    expect(elapsed).toBeLessThan(1500)
    // The client closed the connection: no work continues after the deadline.
    await vi.waitFor(() => expect(serverClosed).toBe(true), { timeout: 2000 })
    expect(closedAt - started).toBeLessThan(2000)
    await new Promise<void>((r) => tarpit.close(() => r()))
  })

  test('AUTH LOGIN fallback', async () => {
    const { port, rec } = await startServer({
      allowInsecureAuth: true,
      hideSTARTTLS: true,
      authMethods: ['LOGIN'],
    })
    await smtpSend(testConnect(), cfg(port, 'none'), ENV, RAW)
    expect(rec.auths).toEqual([{ method: 'LOGIN', username: USER, password: PASS, secure: false }])
    expect(rec.mails).toHaveLength(1)
  })

  test('error messages never contain the password', async () => {
    for (const authMethods of [['PLAIN'], ['LOGIN']]) {
      const { port, rec } = await startServer({
        allowInsecureAuth: true,
        hideSTARTTLS: true,
        authMethods,
      })
      const wrong = `${PASS}-wrong`
      const c = { ...cfg(port, 'none'), password: wrong }
      const e = await failure(smtpSend(testConnect(), c, ENV, RAW))
      expect(rec.auths[0]?.password).toBe(wrong) // the server really saw (and echoed) it
      expect(e.code).toBe(535)
      expect(e.permanent).toBe(true)
      expect(e.message).toMatch(/^authentication failed \(535 /)
      const enc = (s: string) => Buffer.from(s).toString('base64')
      for (const secret of [wrong, PASS, enc(wrong), enc(`\0${USER}\0${wrong}`)]) {
        expect(e.message).not.toContain(secret)
        expect(String(e.stack)).not.toContain(secret)
        expect(JSON.stringify(e)).not.toContain(secret)
      }
      expect(rec.mails).toEqual([])
    }
  })
})

// ------------------------------------------------------------- scripted fake socket

type Script = (cmd: string, tls: boolean) => string[]

/** A scripted in-memory server: `script` maps each client command line to reply chunks. */
function fake(script: Script, greeting: string[] = ['220 fake ESMTP\r\n']) {
  const te = new TextEncoder()
  const td = new TextDecoder()
  const log: string[] = []
  const make = (tls: boolean, initial: string[]): SmtpSocket => {
    const queue = [...initial]
    let upgraded = false
    let pending = ''
    let data = false
    return {
      async read() {
        if (upgraded) throw new Error('read from the pre-TLS socket after the upgrade')
        const c = queue.shift()
        return c === undefined ? null : te.encode(c)
      },
      async write(b) {
        if (upgraded) throw new Error('write to the pre-TLS socket after the upgrade')
        pending += td.decode(b)
        for (;;) {
          if (data) {
            const end = pending.indexOf('\r\n.\r\n')
            if (end < 0) return
            log.push(`${tls ? 'tls:' : ''}<data ${pending.slice(0, end + 2).length}>`)
            pending = pending.slice(end + 5)
            data = false
            queue.push(...script('<end-of-data>', tls))
            continue
          }
          const nl = pending.indexOf('\r\n')
          if (nl < 0) return
          const cmd = pending.slice(0, nl)
          pending = pending.slice(nl + 2)
          log.push(`${tls ? 'tls:' : ''}${cmd}`)
          const out = script(cmd, tls)
          if (cmd === 'DATA' && out[0]?.startsWith('354')) data = true
          queue.push(...out)
        }
      },
      async startTls() {
        upgraded = true
        log.push('<starttls>')
        return make(true, [])
      },
      async close() {},
    }
  }
  const connect = vi.fn<SmtpConnect>(async () => make(false, greeting))
  return { connect, log }
}

const ok: Script = (cmd) => {
  if (cmd.startsWith('EHLO')) return ['250-fake\r\n250 AUTH PLAIN\r\n']
  if (cmd.startsWith('AUTH')) return ['235 ok\r\n']
  if (cmd === 'DATA') return ['354 go\r\n']
  if (cmd === 'QUIT') return ['221 bye\r\n']
  return ['250 ok\r\n']
}

describe('smtpSend protocol handling (scripted socket)', () => {
  test('replies split across chunks, several replies in one chunk, multi-line replies', async () => {
    const { connect, log } = fake(
      (cmd, tls) => {
        // EHLO's reply was already sent together with the greeting.
        if (cmd.startsWith('EHLO')) return []
        if (cmd.startsWith('MAIL')) return ['2', '50-first\r', '\n250-sec', 'ond\r\n250 third\r\n']
        if (cmd === '<end-of-data>') return ['250-queued\r\n', '250 as ABC123\r\n']
        return ok(cmd, tls)
      },
      ['22', '0-fake ESMTP\r\n220 ready\r\n250-fake\r\n250-SIZE 1000\r\n250 AUTH LOGIN PLAIN\r\n'],
    )
    const res = await smtpSend(
      connect,
      { host: 'h', port: 1, secure: 'none', username: 'u', password: 'p', heloName: 'me.example' },
      ENV,
      RAW,
    )
    expect(res.response).toContain('ABC123')
    expect(log).toEqual([
      'EHLO me.example',
      `AUTH PLAIN ${btoa('\0u\0p')}`,
      'MAIL FROM:<help@example.com>',
      'RCPT TO:<user@example.org>',
      'DATA',
      expect.stringMatching(/^<data \d+>$/),
      'QUIT',
    ])
  })

  test('bytes buffered before STARTTLS are discarded (no STARTTLS injection)', async () => {
    const { connect, log } = fake((cmd, tls) => {
      if (cmd.startsWith('EHLO') && !tls) return ['250-fake\r\n250 STARTTLS\r\n']
      // A plaintext attacker appends a reply after 220: it must not be read as the post-TLS reply.
      if (cmd === 'STARTTLS') return ['220 go ahead\r\n554 5.7.0 injected\r\n']
      return ok(cmd, tls)
    })
    await smtpSend(
      connect,
      { host: 'h', port: 1, secure: 'starttls', username: 'u', password: 'p', heloName: 'me' },
      ENV,
      RAW,
    )
    expect(log.slice(0, 5)).toEqual([
      'EHLO me',
      'STARTTLS',
      '<starttls>',
      'tls:EHLO me',
      expect.stringMatching(/^tls:AUTH PLAIN /),
    ])
    expect(log.filter((l) => /^(AUTH|MAIL)/.test(l))).toEqual([])
  })

  test('STARTTLS refused by the server never falls back to plaintext', async () => {
    const { connect, log } = fake((cmd, tls) => {
      if (cmd.startsWith('EHLO')) return ['250-fake\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n']
      if (cmd === 'STARTTLS') return ['454 TLS not available\r\n']
      return ok(cmd, tls)
    })
    const e = await failure(
      smtpSend(
        connect,
        { host: 'h', port: 1, secure: 'starttls', username: 'u', password: 'p', heloName: 'me' },
        ENV,
        RAW,
      ),
    )
    expect(e.code).toBe(454)
    expect(e.permanent).toBe(false)
    expect(log.filter((l) => /^(AUTH|MAIL)/.test(l))).toEqual([])
  })

  test('addresses are validated before any network I/O', async () => {
    for (const env of [
      { from: 'help@example.com', to: 'x@y.com>\r\nRCPT TO:<evil@x.com' },
      { from: 'a@b.com,c@d.com', to: 'user@example.org' },
    ]) {
      const { connect } = fake(ok)
      const p = smtpSend(
        connect,
        { host: 'h', port: 1, secure: 'none', username: '', password: '', heloName: 'me' },
        env,
        RAW,
      )
      await expect(p).rejects.toBeInstanceOf(MailError)
      await expect(p).rejects.toMatchObject({ permanent: true })
      expect(connect).not.toHaveBeenCalled()
    }
  })

  test('connection closed mid-conversation is transient', async () => {
    const { connect } = fake((cmd, tls) => (cmd.startsWith('MAIL') ? [] : ok(cmd, tls)))
    const e = await failure(
      smtpSend(
        connect,
        { host: 'h', port: 1, secure: 'none', username: '', password: '', heloName: 'me' },
        ENV,
        RAW,
      ),
    )
    expect(e.code).toBeNull()
    expect(e.permanent).toBe(false)
  })

  test('a 5xx greeting is permanent', async () => {
    const { connect } = fake(ok, ['554 no service for you\r\n'])
    const e = await failure(
      smtpSend(
        connect,
        { host: 'h', port: 1, secure: 'none', username: '', password: '', heloName: 'me' },
        ENV,
        RAW,
      ),
    )
    expect(e.code).toBe(554)
    expect(e.permanent).toBe(true)
    expect(e.message).toContain('no service for you')
  })

  test('a TLS upgrade that completes after the timeout is closed, not leaked', async () => {
    const closedLate = vi.fn(async () => {})
    let resolveUpgrade: (s: SmtpSocket) => void = () => {}
    const plainClose = vi.fn(async () => {})
    const queue: string[] = ['220 fake\r\n']
    const te = new TextEncoder()
    const plain: SmtpSocket = {
      async read() {
        const c = queue.shift()
        return c === undefined ? null : te.encode(c)
      },
      async write(b) {
        const cmd = new TextDecoder().decode(b).trim()
        if (cmd.startsWith('EHLO')) queue.push('250-fake\r\n250 STARTTLS\r\n')
        if (cmd === 'STARTTLS') queue.push('220 go\r\n')
      },
      startTls: () =>
        new Promise<SmtpSocket>((r) => {
          resolveUpgrade = r
        }),
      close: plainClose,
    }
    const e = await failure(
      smtpSend(
        async () => plain,
        { host: 'h', port: 1, secure: 'starttls', username: '', password: '', heloName: 'me' },
        ENV,
        RAW,
        { timeoutMs: 50 },
      ),
    )
    expect(e.permanent).toBe(false)
    expect(e.message).toMatch(/TLS handshake/)
    expect(plainClose).toHaveBeenCalled()
    // The abandoned upgrade finally completes: its socket must be closed.
    resolveUpgrade({
      read: async () => null,
      write: async () => {},
      startTls: async () => {
        throw new Error('no')
      },
      close: closedLate,
    })
    await vi.waitFor(() => expect(closedLate).toHaveBeenCalledTimes(1))
  })
})

// R15: session-level failures (before MAIL FROM) pause the queue; message-level ones do not.
describe('smtpSend error classification', { timeout: 15_000 }, () => {
  const kindOf = async (p: Promise<unknown>) => (await failure(p)).kind

  test('AUTH rejection, missing STARTTLS, certificate and connect failures are config errors', async () => {
    const auth = await startServer({ allowInsecureAuth: true, hideSTARTTLS: true })
    expect(
      await kindOf(
        smtpSend(testConnect(), { ...cfg(auth.port, 'none'), password: 'wrong' }, ENV, RAW),
      ),
    ).toBe('config')

    const noTls = await startServer({ allowInsecureAuth: true, disabledCommands: ['STARTTLS'] })
    expect(await kindOf(smtpSend(testConnect(), cfg(noTls.port, 'starttls'), ENV, RAW))).toBe(
      'config',
    )

    const tls = await startServer({ secure: true })
    const cert = await failure(smtpSend(connectNode, cfg(tls.port, 'tls'), ENV, RAW))
    expect(cert.kind).toBe('config')
    expect(cert.permanent).toBe(false)

    const probe = createServer()
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
    const closed = (probe.address() as AddressInfo).port
    await new Promise<void>((r) => probe.close(() => r()))
    expect(await kindOf(smtpSend(testConnect(), cfg(closed, 'none'), ENV, RAW))).toBe('config')
  })

  test('greeting, EHLO and STARTTLS failures are config errors (scripted)', async () => {
    const base = { host: 'h', port: 1, username: 'u', password: 'p', heloName: 'me' }
    const greet = fake(ok, ['554 no service for you\r\n'])
    expect(await kindOf(smtpSend(greet.connect, { ...base, secure: 'none' }, ENV, RAW))).toBe(
      'config',
    )
    const tlsRefused = fake((cmd, tls) => {
      if (cmd.startsWith('EHLO')) return ['250-fake\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n']
      if (cmd === 'STARTTLS') return ['454 TLS not available\r\n']
      return ok(cmd, tls)
    })
    expect(
      await kindOf(smtpSend(tlsRefused.connect, { ...base, secure: 'starttls' }, ENV, RAW)),
    ).toBe('config')
    const authTemp = fake((cmd, tls) => (cmd.startsWith('AUTH') ? ['454 later\r\n'] : ok(cmd, tls)))
    expect(await kindOf(smtpSend(authTemp.connect, { ...base, secure: 'none' }, ENV, RAW))).toBe(
      'config',
    )
    // A bad sender address is configuration too (it is the configured from address).
    const local = fake(ok)
    expect(
      await kindOf(
        smtpSend(local.connect, { ...base, secure: 'none' }, { ...ENV, from: 'a b@x' }, RAW),
      ),
    ).toBe('config')
    expect(local.connect).not.toHaveBeenCalled()
  })

  test('message-level rejections stay permanent or transient', async () => {
    const base = {
      host: 'h',
      port: 1,
      username: '',
      password: '',
      heloName: 'me',
      secure: 'none' as const,
    }
    const rcpt = fake((cmd, tls) =>
      cmd.startsWith('RCPT') ? ['550 no such user\r\n'] : ok(cmd, tls),
    )
    const e = await failure(smtpSend(rcpt.connect, base, ENV, RAW))
    expect(e.kind).toBe('permanent')
    expect(e.permanent).toBe(true)
    const data = fake((cmd, tls) => (cmd === '<end-of-data>' ? ['552 too big\r\n'] : ok(cmd, tls)))
    expect(await kindOf(smtpSend(data.connect, base, ENV, RAW))).toBe('permanent')
    const busy = fake((cmd, tls) => (cmd.startsWith('MAIL') ? ['451 later\r\n'] : ok(cmd, tls)))
    expect(await kindOf(smtpSend(busy.connect, base, ENV, RAW))).toBe('transient')
    const lost = fake((cmd, tls) => (cmd.startsWith('MAIL') ? [] : ok(cmd, tls)))
    expect(await kindOf(smtpSend(lost.connect, base, ENV, RAW))).toBe('transient')
    const badRcpt = fake(ok)
    expect(await kindOf(smtpSend(badRcpt.connect, base, { ...ENV, to: 'x y@z' }, RAW))).toBe(
      'permanent',
    )
  })
})
