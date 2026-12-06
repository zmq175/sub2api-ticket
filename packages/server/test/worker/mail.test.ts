// Runs inside workerd. The SMTP server lives in Node (test/worker/global-setup.ts).
import { describe, expect, inject, test, vi } from 'vitest'
import { SmtpError, smtpSend } from '../../src/mail/smtp'
import { connectWorker, createWorkerConnect } from '../../src/mail/socket-worker'
import { createWorkerMail } from '../../src/runtime/worker'

const RAW = [
  'From: <help@example.com>',
  'To: <user@example.org>',
  'Subject: hi from workerd',
  '',
  'first line',
  '.leading dot',
  'last line',
].join('\r\n')
const ENV = { from: 'help@example.com', to: 'user@example.org' }

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('')
}

describe('connectWorker (cloudflare:sockets)', () => {
  test('round trip to a real SMTP server on 127.0.0.1', async () => {
    const port = inject('smtpPort')
    const res = await smtpSend(
      connectWorker,
      // 'none' is test-only here; createTransport refuses it on Workers.
      { host: '127.0.0.1', port, secure: 'none', username: '', password: '', heloName: 'w.test' },
      ENV,
      RAW,
      { timeoutMs: 10_000 },
    )
    // The server answers with the SHA-256 of what it received (dot-stuffing undone).
    expect(res.response).toBe(`250 queued as ${await sha256Hex(`${RAW}\r\n`)}`)
  })

  test('port 25 is refused on workers', async () => {
    const e = await connectWorker({ host: 'smtp.example.com', port: 25, secure: 'tls' }).catch(
      (x: unknown) => x,
    )
    expect(e).toBeInstanceOf(SmtpError)
    expect((e as SmtpError).permanent).toBe(true)
    expect((e as SmtpError).message).toBe('port 25 is blocked on Workers')

    const viaSend = await smtpSend(
      connectWorker,
      {
        host: 'smtp.example.com',
        port: 25,
        secure: 'starttls',
        username: '',
        password: '',
        heloName: 'w',
      },
      ENV,
      RAW,
    ).catch((x: unknown) => x)
    expect(viaSend).toBeInstanceOf(SmtpError)
    expect((viaSend as SmtpError).permanent).toBe(true)
  })
})

// ------------------------------------------------------------------ stream adaptation (fake connect)

interface FakeSock {
  socket: Socket
  written: string[]
  lockedAtUpgrade: boolean | null
  close: ReturnType<typeof vi.fn>
}

function fakeSocket(
  replies: string[],
  next?: FakeSock,
  opened: Promise<unknown> = Promise.resolve({}),
): FakeSock {
  const te = new TextEncoder()
  const td = new TextDecoder()
  const f: FakeSock = {
    written: [],
    lockedAtUpgrade: null,
    close: vi.fn(async () => {}),
    socket: undefined as unknown as Socket,
  }
  const readable = new ReadableStream<Uint8Array>({
    start(c) {
      for (const r of replies) c.enqueue(te.encode(r))
      c.close()
    },
  })
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      f.written.push(td.decode(chunk))
    },
  })
  opened.catch(() => {})
  f.socket = {
    readable,
    writable,
    opened,
    closed: new Promise<void>(() => {}),
    upgraded: false,
    secureTransport: 'starttls',
    close: f.close,
    startTls: () => {
      f.lockedAtUpgrade = readable.locked || writable.locked
      if (!next) throw new Error('no upgrade')
      return next.socket
    },
  } as unknown as Socket
  return f
}

describe('createWorkerConnect (fake cloudflare:sockets)', () => {
  test('maps secure to secureTransport', async () => {
    const calls: unknown[] = []
    const connect = createWorkerConnect((addr, opts) => {
      calls.push([addr, opts])
      return fakeSocket([]).socket
    })
    await connect({ host: 'smtp.x.com', port: 465, secure: 'tls' })
    await connect({ host: 'smtp.x.com', port: 587, secure: 'starttls' })
    await connect({ host: 'smtp.x.com', port: 2525, secure: 'none' })
    expect(calls).toEqual([
      [
        { hostname: 'smtp.x.com', port: 465 },
        { secureTransport: 'on', allowHalfOpen: false },
      ],
      [
        { hostname: 'smtp.x.com', port: 587 },
        { secureTransport: 'starttls', allowHalfOpen: false },
      ],
      [
        { hostname: 'smtp.x.com', port: 2525 },
        { secureTransport: 'off', allowHalfOpen: false },
      ],
    ])
  })

  test('reads chunks, EOF is null, writes go to the writable', async () => {
    const f = fakeSocket(['220 hi\r\n', '250 ok\r\n'])
    const s = await createWorkerConnect(() => f.socket)({ host: 'h', port: 587, secure: 'none' })
    expect(new TextDecoder().decode((await s.read()) as Uint8Array)).toBe('220 hi\r\n')
    expect(new TextDecoder().decode((await s.read()) as Uint8Array)).toBe('250 ok\r\n')
    expect(await s.read()).toBeNull()
    await s.write(new TextEncoder().encode('QUIT\r\n'))
    expect(f.written).toEqual(['QUIT\r\n'])
    await s.close()
    expect(f.close).toHaveBeenCalled()
  })

  test('startTls releases the locks first and switches to the new streams', async () => {
    const tls = fakeSocket(['250 secure\r\n'])
    const plain = fakeSocket(['220 plain\r\n'], tls)
    const s = await createWorkerConnect(() => plain.socket)({
      host: 'h',
      port: 587,
      secure: 'starttls',
    })
    await s.read()
    await s.write(new TextEncoder().encode('STARTTLS\r\n'))
    const up = await s.startTls()
    expect(plain.lockedAtUpgrade).toBe(false)
    expect(new TextDecoder().decode((await up.read()) as Uint8Array)).toBe('250 secure\r\n')
    await up.write(new TextEncoder().encode('EHLO me\r\n'))
    expect(tls.written).toEqual(['EHLO me\r\n'])
    expect(plain.written).toEqual(['STARTTLS\r\n'])
    await up.close()
    expect(tls.close).toHaveBeenCalled()
  })

  test('a failed connection rejects at connect time', async () => {
    const f = fakeSocket([], undefined, Promise.reject(new Error('connection refused')))
    await expect(
      createWorkerConnect(() => f.socket)({ host: 'h', port: 587, secure: 'tls' }),
    ).rejects.toThrow('connection refused')
  })
})

describe('worker runtime mail deps', () => {
  test('cloudflareSend forwards to the EMAIL binding, absent without it', async () => {
    const send = vi.fn(async () => ({ messageId: 'cf-1' }))
    const mail = createWorkerMail({ EMAIL: { send } as unknown as SendEmail })
    expect(mail.connect).toBe(connectWorker)
    const msg = {
      to: 'u@y.com',
      from: { email: 'n@x.com', name: 'N' },
      subject: 's',
      text: 't',
      html: 'h',
      headers: {},
    }
    expect(await mail.cloudflareSend?.(msg)).toEqual({ messageId: 'cf-1' })
    expect(send).toHaveBeenCalledWith(msg)
    expect(createWorkerMail({}).cloudflareSend).toBeUndefined()
  })
})
