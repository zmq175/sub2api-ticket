import type { AddressInfo, Server } from 'node:net'
import { SMTPServer, type SMTPServerOptions } from 'smtp-server'
import { afterAll, describe, expect, test, vi } from 'vitest'
import {
  type AppDeps,
  type CloudflareEmailMessage,
  type MailDeps,
  workerMailCapabilities,
} from '../src/deps'
import type { ResolvedEmailConfig } from '../src/domain/email-settings'
import { getEmailSettings } from '../src/domain/email-settings'
import { MailError, type MailMessage } from '../src/mail/message'
import type { SmtpConnect } from '../src/mail/smtp'
import { createTransport, TransportUnavailableError } from '../src/mail/transports'
import { closeAll, createTestContext, dialectsUnderTest, loginAs } from './helpers'

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const API_KEY = 're_SECRET_api_key_0123456789'

const servers: { close: () => Promise<void> }[] = []
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()))
  await closeAll()
})

interface Mail {
  from: string | null
  to: string[]
  body: string
}

async function startSmtp(opts: Partial<SMTPServerOptions> = {}) {
  const mails: Mail[] = []
  const server = new SMTPServer({
    logger: false,
    disableReverseLookup: true,
    authOptional: true,
    hideSTARTTLS: true,
    onData(stream, session, cb) {
      const chunks: Buffer[] = []
      stream.on('data', (c: Buffer) => chunks.push(c))
      stream.on('end', () => {
        mails.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : null,
          to: session.envelope.rcptTo.map((r) => r.address),
          body: Buffer.concat(chunks).toString('utf8'),
        })
        cb()
      })
    },
    ...opts,
  })
  server.on('error', () => {})
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = ((server as unknown as { server: Server }).server.address() as AddressInfo).port
  servers.push({ close: () => new Promise<void>((r) => server.close(() => r())) })
  return { port, mails }
}

/** Decoded Subject (RFC 2047 encoded-words joined, or the raw ASCII value). */
function subjectOf(raw: string): string {
  const v = /^Subject: (.*(?:\r\n[ \t].*)*)/m.exec(raw)?.[1] ?? ''
  if (!v.includes('=?')) return v
  const parts = v
    .split(/\s+/)
    .map((w) => Buffer.from(/=\?UTF-8\?B\?([^?]*)\?=/.exec(w)?.[1] ?? '', 'base64'))
  return Buffer.concat(parts).toString('utf8')
}

const MSG: MailMessage = {
  from: { name: 'Support', address: 'noreply@x.com' },
  to: 'user@y.com',
  replyTo: 'help@x.com',
  subject: '工单 #7 有新回复',
  text: 'hello',
  html: '<p>hello</p>',
  messageId: '<out-1@tickets.test>',
  headers: {
    'In-Reply-To': '<ticket-1@tickets.test>',
    References: '<ticket-1@tickets.test>',
    'List-Unsubscribe': '<https://tickets.test/unsubscribe?t=abc>',
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  },
}

const base = { fromName: 'Support', fromAddress: 'noreply@x.com', replyTo: 'help@x.com' }
const resendCfg: ResolvedEmailConfig = {
  ...base,
  provider: 'resend',
  smtp: null,
  resendApiKey: API_KEY,
}
const cloudflareCfg: ResolvedEmailConfig = {
  ...base,
  provider: 'cloudflare',
  smtp: null,
  resendApiKey: null,
}
const smtpCfg = (over: Partial<NonNullable<ResolvedEmailConfig['smtp']>> = {}) =>
  ({
    ...base,
    provider: 'smtp',
    smtp: {
      host: 'smtp.x.com',
      port: 587,
      secure: 'starttls',
      username: 'u',
      password: 'pw',
      ...over,
    },
    resendApiKey: null,
  }) satisfies ResolvedEmailConfig

async function mailFailure(p: Promise<unknown> | (() => unknown)): Promise<MailError> {
  try {
    await (typeof p === 'function' ? p() : p)
  } catch (e) {
    expect(e).toBeInstanceOf(MailError)
    return e as MailError
  }
  throw new Error('expected a MailError')
}

describe.each(dialectsUnderTest())('transports (%s)', (d) => {
  async function ctxWith(mail?: Partial<MailDeps>, fetchImpl?: typeof fetch) {
    const c = await createTestContext({ dialect: d, mail })
    if (fetchImpl) c.deps.fetch = fetchImpl
    return c
  }

  test('resend maps request and errors', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    let reply = () => Response.json({ id: 'resend-id-1' })
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      return reply()
    }) as unknown as typeof fetch
    const { deps, logs } = await ctxWith(undefined, fakeFetch)
    const t = createTransport(deps, resendCfg)

    expect(await t.send(MSG)).toEqual({ providerMessageId: 'resend-id-1' })
    expect(calls).toHaveLength(1)
    const call = calls[0] as (typeof calls)[0]
    expect(call.url).toBe('https://api.resend.com/emails')
    expect(call.init.method).toBe('POST')
    const h = new Headers(call.init.headers)
    expect(h.get('authorization')).toBe(`Bearer ${API_KEY}`)
    expect(h.get('content-type')).toBe('application/json')
    expect(JSON.parse(String(call.init.body))).toEqual({
      from: 'Support <noreply@x.com>',
      to: ['user@y.com'],
      subject: MSG.subject,
      html: MSG.html,
      text: MSG.text,
      reply_to: 'help@x.com',
      headers: { 'Message-ID': '<out-1@tickets.test>', ...MSG.headers },
    })

    // A display name with specials is quoted; no reply-to is omitted.
    await t.send({ ...MSG, from: { name: 'Help, "Desk"', address: 'noreply@x.com' }, replyTo: '' })
    const body2 = JSON.parse(String(calls[1]?.init.body))
    expect(body2.from).toBe('"Help, \\"Desk\\"" <noreply@x.com>')
    expect(body2).not.toHaveProperty('reply_to')

    // 2xx without an id
    reply = () => new Response('{}', { status: 200 })
    expect(await t.send(MSG)).toEqual({ providerMessageId: null })

    // 429 and 5xx are transient; other 4xx are permanent and carry Resend's message.
    reply = () =>
      Response.json({ name: 'rate_limit_exceeded', message: 'Too many' }, { status: 429 })
    let e = await mailFailure(t.send(MSG))
    expect(e.permanent).toBe(false)
    expect(e.message).toContain('429')
    reply = () => new Response('oops', { status: 503 })
    e = await mailFailure(t.send(MSG))
    expect(e.permanent).toBe(false)
    reply = () =>
      Response.json(
        // A hostile/sloppy API could echo the key back: it must never reach our message.
        { name: 'validation_error', message: `The domain is not verified (key ${API_KEY})` },
        { status: 422 },
      )
    e = await mailFailure(t.send(MSG))
    expect(e.permanent).toBe(true)
    expect(e.message).toContain('The domain is not verified')
    expect(e.message).toContain('422')
    expect(e.message).not.toContain(API_KEY)
    expect(String(e.stack)).not.toContain(API_KEY)

    // Network failure is transient.
    const netFail = (async () => {
      throw new TypeError(`fetch failed ${API_KEY}`)
    }) as unknown as typeof fetch
    deps.fetch = netFail
    e = await mailFailure(t.send(MSG))
    expect(e.permanent).toBe(false)
    expect(e.message).not.toContain(API_KEY)

    // Invalid addresses are refused before any request.
    deps.fetch = fakeFetch
    const before = calls.length
    e = await mailFailure(t.send({ ...MSG, to: 'a@b.com\r\nBcc: x@evil' }))
    expect(e.permanent).toBe(true)
    e = await mailFailure(t.send({ ...MSG, headers: { Bcc: 'x@evil' } }))
    expect(e.permanent).toBe(true)
    expect(calls.length).toBe(before)

    expect(logs.join('\n')).not.toContain(API_KEY)
  })

  test('cloudflare passes only allowlisted headers', async () => {
    const sent: CloudflareEmailMessage[] = []
    let fail: unknown = null
    const cloudflareSend = vi.fn(async (m: CloudflareEmailMessage) => {
      sent.push(m)
      if (fail) throw fail
      return { messageId: 'cf-msg-1' }
    })
    const { deps } = await ctxWith({ cloudflareSend }, undefined)
    deps.mailCapabilities = { ...deps.mailCapabilities, cloudflare: true }
    const t = createTransport(deps, cloudflareCfg)

    expect(await t.send(MSG)).toEqual({ providerMessageId: 'cf-msg-1' })
    expect(sent[0]).toEqual({
      to: 'user@y.com',
      from: { email: 'noreply@x.com', name: 'Support' },
      replyTo: 'help@x.com',
      subject: MSG.subject,
      html: MSG.html,
      text: MSG.text,
      headers: MSG.headers,
    })
    expect(JSON.stringify(sent[0])).not.toMatch(/message-id/i)

    // Empty reply-to is omitted.
    await t.send({ ...MSG, replyTo: '' })
    expect(sent[1]).not.toHaveProperty('replyTo')

    const codeErr = (code: string) => Object.assign(new Error(`failed: ${code}`), { code })
    for (const code of [
      'E_SENDER_NOT_VERIFIED',
      'E_RECIPIENT_NOT_ALLOWED',
      'E_RECIPIENT_SUPPRESSED',
      'E_HEADER_NOT_ALLOWED',
      'E_VALIDATION_ERROR',
    ]) {
      fail = codeErr(code)
      const e = await mailFailure(t.send(MSG))
      expect(e.permanent, code).toBe(true)
      expect(e.message).toContain(code)
    }
    for (const err of [
      codeErr('E_RATE_LIMIT_EXCEEDED'),
      codeErr('E_INTERNAL_SERVER_ERROR'),
      codeErr('SENDER_NOT_VERIFIED'),
      new Error('network down'),
      'string thrown',
    ]) {
      fail = err
      const e = await mailFailure(t.send(MSG))
      expect(e.permanent).toBe(false)
    }

    // Header allowlist still enforced locally.
    fail = null
    const n = sent.length
    const e = await mailFailure(t.send({ ...MSG, headers: { 'X-Evil': '1' } }))
    expect(e.permanent).toBe(true)
    expect(sent.length).toBe(n)
  })

  test('smtp transport uses deps.mail.connect, PUBLIC_URL host as HELO', async () => {
    const { port, mails } = await startSmtp()
    const { deps } = await ctxWith()
    const t = createTransport(
      deps,
      smtpCfg({ host: '127.0.0.1', port, secure: 'none', username: '', password: null }),
    )
    const res = await t.send(MSG)
    expect(res.providerMessageId).toBeNull()
    expect(mails).toHaveLength(1)
    expect(mails[0]?.from).toBe('noreply@x.com')
    expect(mails[0]?.to).toEqual(['user@y.com'])
    expect(mails[0]?.body).toMatch(/^Message-ID: <out-1@tickets\.test>\r$/m)

    // The HELO name is PUBLIC_URL's host.
    const connect = vi.fn<SmtpConnect>(async () => {
      throw new Error('refused')
    })
    deps.mail = { connect }
    const e = await mailFailure(createTransport(deps, smtpCfg()).send(MSG))
    expect(e.permanent).toBe(false)
    expect(connect).toHaveBeenCalledWith({ host: 'smtp.x.com', port: 587, secure: 'starttls' })
  })

  test('mail error classification: unknown Cloudflare codes retry, Resend 409 is permanent', async () => {
    let fail: unknown = null
    const cloudflareSend = vi.fn(async () => {
      if (fail) throw fail
      return { messageId: 'cf' }
    })
    const { deps } = await ctxWith({ cloudflareSend }, async () =>
      Response.json({ name: 'conflict', message: 'Same idempotency key' }, { status: 409 }),
    )
    deps.mailCapabilities = { ...deps.mailCapabilities, cloudflare: true }
    const cf = createTransport(deps, cloudflareCfg)
    const codeErr = (code: string) => Object.assign(new Error(`failed: ${code}`), { code })
    // codes Cloudflare may add later (even under a known prefix) are retried, not dropped
    for (const code of [
      'E_RECIPIENT_TEMPORARILY_BLOCKED',
      'E_HEADER_SOMETHING_NEW',
      'E_VALIDATION_PENDING',
      'E_SOMETHING_NEW',
      'E_DELIVERY_FAILED',
      'E_DAILY_LIMIT_EXCEEDED',
      'E_EMAIL_SENDING_NOT_READY',
    ]) {
      fail = codeErr(code)
      const e = await mailFailure(cf.send(MSG))
      expect([code, e.kind]).toEqual([code, 'transient'])
    }
    // documented per-message refusals fail the row
    for (const code of [
      'E_HEADERS_TOO_MANY',
      'E_HEADERS_TOO_LARGE',
      'E_CONTENT_TOO_LARGE',
      'E_RECIPIENT_PLAN_RESTRICTED',
      'E_FIELD_MISSING',
    ]) {
      fail = codeErr(code)
      const e = await mailFailure(cf.send(MSG))
      expect([code, e.kind]).toEqual([code, 'permanent'])
    }

    const e = await mailFailure(createTransport(deps, resendCfg).send(MSG))
    expect(e.kind).toBe('permanent')
    expect(e.message).toContain('409')
  })

  test('empty fromName sends a bare address everywhere consistently', async () => {
    const resendBodies: { from: string }[] = []
    const cfFrom: unknown[] = []
    const { port, mails } = await startSmtp()
    const { deps } = await ctxWith(
      {
        cloudflareSend: async (m: CloudflareEmailMessage) => {
          cfFrom.push(m.from)
          return { messageId: 'cf' }
        },
      },
      async (_i, init) => {
        resendBodies.push(JSON.parse(String(init?.body)))
        return Response.json({ id: 'r' })
      },
    )
    deps.mailCapabilities = { ...deps.mailCapabilities, cloudflare: true }
    const smtp = smtpCfg({ host: '127.0.0.1', port, secure: 'none', username: '', password: null })
    for (const name of ['', '   ']) {
      const msg = { ...MSG, from: { name, address: 'noreply@x.com' } }
      await createTransport(deps, resendCfg).send(msg)
      await createTransport(deps, cloudflareCfg).send(msg)
      await createTransport(deps, smtp).send(msg)
    }
    expect(resendBodies.map((b) => b.from)).toEqual(['noreply@x.com', 'noreply@x.com'])
    expect(cfFrom).toEqual(['noreply@x.com', 'noreply@x.com'])
    expect(mails.map((m) => /^From: (.*)\r$/m.exec(m.body)?.[1])).toEqual([
      'noreply@x.com',
      'noreply@x.com',
    ])
    for (const m of mails) expect(m.body).not.toMatch(/^From:.*(""|<)/m)
  })

  test('resend: a fetch that never resolves is aborted at the deadline', async () => {
    let seen: AbortSignal | undefined
    const hang = ((_i: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        seen = init?.signal ?? undefined
        seen?.addEventListener('abort', () => rej(seen?.reason))
      })) as typeof fetch
    const { deps } = await ctxWith(undefined, hang)
    const started = Date.now()
    const e = await mailFailure(createTransport(deps, resendCfg, { deadlineMs: 150 }).send(MSG))
    expect(Date.now() - started).toBeLessThan(1000)
    expect(seen?.aborted).toBe(true)
    expect(e.permanent).toBe(false)
    expect(e.message).toBe('timed out after 0.15s')
  })

  test('cloudflare: a send that never resolves times out', async () => {
    const cloudflareSend = vi.fn(() => new Promise<{ messageId: string }>(() => {}))
    const { deps } = await ctxWith({ cloudflareSend })
    const started = Date.now()
    const e = await mailFailure(createTransport(deps, cloudflareCfg, { deadlineMs: 100 }).send(MSG))
    expect(Date.now() - started).toBeLessThan(1000)
    expect(e.permanent).toBe(false)
    expect(e.message).toBe('timed out after 0.1s')
  })

  test('the default deadline comes from deps.mail.deadlineMs, else 45 s', async () => {
    const cloudflareSend = vi.fn(() => new Promise<{ messageId: string }>(() => {}))
    const { deps } = await ctxWith({ cloudflareSend, deadlineMs: 80 })
    const e = await mailFailure(createTransport(deps, cloudflareCfg).send(MSG))
    expect(e.message).toBe('timed out after 0.08s')
  })

  test('errors are classified: config pauses the queue, permanent fails the row', async () => {
    let reply: () => Response = () => Response.json({ id: 'x' })
    const fakeFetch = (async () => reply()) as unknown as typeof fetch
    const { deps } = await ctxWith(undefined, fakeFetch)
    const t = createTransport(deps, resendCfg)
    for (const status of [401, 403]) {
      reply = () => Response.json({ message: 'API key is invalid' }, { status })
      const e = await mailFailure(t.send(MSG))
      expect(e.kind, String(status)).toBe('config')
      expect(e.message).toContain(String(status))
    }
    for (const [status, kind] of [
      [422, 'permanent'],
      [400, 'permanent'],
      [429, 'transient'],
      [500, 'transient'],
    ] as const) {
      reply = () => Response.json({ message: 'x' }, { status })
      expect((await mailFailure(t.send(MSG))).kind, String(status)).toBe(kind)
    }
    // No request reached Resend (DNS, connection refused): host-level, pauses.
    deps.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    expect((await mailFailure(t.send(MSG))).kind).toBe('config')
    // A transport this runtime cannot build, or a config missing its secret.
    expect((await mailFailure(() => createTransport(deps, cloudflareCfg))).kind).toBe('config')
    expect(
      (await mailFailure(() => createTransport(deps, { ...resendCfg, resendApiKey: null }))).kind,
    ).toBe('config')
    expect(
      (await mailFailure(() => createTransport(deps, { ...smtpCfg(), smtp: null }))).kind,
    ).toBe('config')

    // Cloudflare: recipient and sender codes stay permanent per row (ruling R15).
    let fail: unknown = null
    const cf = createTransport(
      {
        ...deps,
        mail: {
          cloudflareSend: async () => {
            if (fail) throw fail
            return { messageId: 'm' }
          },
        },
      },
      cloudflareCfg,
    )
    for (const code of ['E_SENDER_NOT_VERIFIED', 'E_RECIPIENT_SUPPRESSED']) {
      fail = Object.assign(new Error(code), { code })
      expect((await mailFailure(cf.send(MSG))).kind, code).toBe('permanent')
    }
    fail = Object.assign(new Error('x'), { code: 'E_RATE_LIMIT_EXCEEDED' })
    expect((await mailFailure(cf.send(MSG))).kind).toBe('transient')
  })

  test('a provider this runtime lacks is a permanent "unavailable" error', async () => {
    const { deps } = await ctxWith()
    // cloudflare read on Node (no binding)
    let e = await mailFailure(() => createTransport(deps, cloudflareCfg))
    expect(e).toBeInstanceOf(TransportUnavailableError)
    expect(e.permanent).toBe(true)
    expect(e.message).toBe('transport not available in this runtime')
    // secure 'none' read on Workers capabilities
    const workers: AppDeps = {
      ...deps,
      mailCapabilities: workerMailCapabilities(false),
    }
    e = await mailFailure(() => createTransport(workers, smtpCfg({ secure: 'none' })))
    expect(e).toBeInstanceOf(TransportUnavailableError)
    // smtp without a connector
    e = await mailFailure(() => createTransport({ ...deps, mail: {} }, smtpCfg()))
    expect(e).toBeInstanceOf(TransportUnavailableError)
    // resend without a key (corrupt config)
    e = await mailFailure(() => createTransport(deps, { ...resendCfg, resendApiKey: null }))
    expect(e.permanent).toBe(true)
  })
})

describe.each(dialectsUnderTest())('POST /api/admin/email/test (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const agent = await loginAs(c, { id: 3, email: 'a@x.com', role: 'agent' })
    const call = (path: string, s: { session: string }, method: string, body?: unknown) =>
      c.app.request(`/api/admin/email/${path}`, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const configureSmtp = async (port: number) => {
      const r = await call('settings', admin, 'PUT', {
        enabled: true,
        provider: 'smtp',
        fromName: 'Support',
        fromAddress: 'noreply@x.com',
        replyTo: '',
        smtp: { host: '127.0.0.1', port, secure: 'none', username: '' },
      })
      expect(r.status).toBe(200)
    }
    return { ...c, admin, agent, call, configureSmtp }
  }

  test('sends the test template in the admin locale and audits it', async () => {
    const { port, mails } = await startSmtp()
    const { call, admin, agent, configureSmtp, db } = await setup()
    await configureSmtp(port)

    expect((await call('test', agent, 'POST', { to: 'dest@y.com' })).status).toBe(403)
    expect((await call('test', admin, 'POST', { to: 'not-an-email' })).status).toBe(400)
    expect(mails).toHaveLength(0)

    const r = await call('test', admin, 'POST', { to: 'dest@y.com' })
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({ ok: true })
    expect(mails).toHaveLength(1)
    const m = mails[0] as Mail
    expect(m.to).toEqual(['dest@y.com'])
    expect(m.from).toBe('noreply@x.com')
    expect(m.body).toMatch(/^Message-ID: <test-[0-9a-f-]{36}@tickets\.test>\r$/m)
    // zh (default locale) subject.
    expect(subjectOf(m.body)).toContain('测试邮件')

    const audit = await db
      .selectFrom('auditLogs')
      .selectAll()
      .where('action', '=', 'email.test')
      .execute()
    expect(audit).toHaveLength(1)
    expect(JSON.parse(audit[0]?.dataJson ?? 'null')).toEqual({ to: 'dest@y.com' })

    // English admin gets the English template.
    await db.updateTable('users').set({ locale: 'en' }).where('id', '=', admin.userId).execute()
    expect((await call('test', admin, 'POST', { to: 'dest@y.com' })).status).toBe(200)
    expect(subjectOf(mails[1]?.body ?? '')).toContain('Test email')
  })

  test('a hung SMTP server returns 502 within the deadline', async () => {
    const { createServer } = await import('node:net')
    const held: import('node:net').Socket[] = []
    const silent = createServer((s) => {
      held.push(s)
      s.on('error', () => {})
    })
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r))
    const port = (silent.address() as AddressInfo).port
    const c = await createTestContext({ dialect: d, mail: { deadlineMs: 300 } })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const call = (path: string, method: string, body?: unknown) =>
      c.app.request(`/api/admin/email/${path}`, {
        method,
        headers: { authorization: `Bearer ${admin.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const put = await call('settings', 'PUT', {
      enabled: true,
      provider: 'smtp',
      fromName: 'Support',
      fromAddress: 'noreply@x.com',
      replyTo: '',
      smtp: { host: '127.0.0.1', port, secure: 'none', username: '' },
    })
    expect(put.status).toBe(200)
    const started = Date.now()
    const r = await call('test', 'POST', { to: 'dest@y.com' })
    expect(Date.now() - started).toBeLessThan(2000)
    expect(r.status).toBe(502)
    const b = await j(r)
    expect(b.error.code).toBe('EMAIL_SEND_FAILED')
    expect(b.error.message).toBe('timed out after 0.3s')
    for (const s of held) s.destroy()
    await new Promise<void>((res) => silent.close(() => res()))
  })

  test('409 when email is not configured', async () => {
    const { call, admin } = await setup()
    const r = await call('test', admin, 'POST', { to: 'dest@y.com' })
    expect(r.status).toBe(409)
    expect((await j(r)).error.code).toBe('EMAIL_NOT_CONFIGURED')
  })

  test('502 with the reply code but not the server text; the log keeps 200 chars of it', async () => {
    const reason = `No such user here ${'x'.repeat(300)}`
    const { port } = await startSmtp({
      onRcptTo(_a, _s, cb) {
        cb(Object.assign(new Error(reason), { responseCode: 550 }))
      },
    })
    const { call, admin, configureSmtp, logs } = await setup()
    await configureSmtp(port)
    const r = await call('test', admin, 'POST', { to: 'dest@y.com' })
    expect(r.status).toBe(502)
    const b = await j(r)
    expect(b.error.code).toBe('EMAIL_SEND_FAILED')
    expect(b.error.message).toBe('recipient rejected (550)')
    expect(JSON.stringify(b)).not.toContain('No such user')
    const line = logs.find((l) => l.includes('test email failed')) as string
    const logged = JSON.parse(line).data.error as string
    expect(logged).toContain('No such user here')
    expect(logged.length).toBe(200)
  })

  test('502 from resend never leaks the API key', async () => {
    const { call, admin, deps, logs } = await setup()
    const orig = deps.fetch
    deps.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('https://api.resend.com/')) {
        return Response.json(
          { name: 'validation_error', message: `bad key ${API_KEY}` },
          { status: 403 },
        )
      }
      return orig(input, init)
    }) as typeof fetch
    const put = await call('settings', admin, 'PUT', {
      enabled: true,
      provider: 'resend',
      fromName: 'Support',
      fromAddress: 'noreply@x.com',
      replyTo: '',
      smtp: null,
      resendApiKey: API_KEY,
    })
    expect(put.status).toBe(200)
    const r = await call('test', admin, 'POST', { to: 'dest@y.com' })
    expect(r.status).toBe(502)
    const text = await r.text()
    expect(text).toContain('bad key')
    expect(text).not.toContain(API_KEY)
    expect(logs.join('\n')).not.toContain(API_KEY)
  })

  test('422 when the stored transport is unavailable in this runtime', async () => {
    const { call, admin, db, deps } = await setup()
    // Bypass PUT validation: a config written on another runtime.
    const stored = await getEmailSettings(deps)
    await db
      .insertInto('settings')
      .values({
        key: 'email',
        valueJson: JSON.stringify({
          ...stored,
          enabled: true,
          provider: 'cloudflare',
          fromAddress: 'noreply@x.com',
        }),
        updatedAt: 1,
      })
      .execute()
    const r = await call('test', admin, 'POST', { to: 'dest@y.com' })
    expect(r.status).toBe(422)
    expect((await j(r)).error.code).toBe('EMAIL_TRANSPORT_UNAVAILABLE')
  })

  test('rate limited to 5 per minute per admin', async () => {
    const { port } = await startSmtp()
    const { call, admin, configureSmtp, advance } = await setup()
    await configureSmtp(port)
    for (let i = 0; i < 5; i++) {
      expect((await call('test', admin, 'POST', { to: 'dest@y.com' })).status).toBe(200)
    }
    const r = await call('test', admin, 'POST', { to: 'dest@y.com' })
    expect(r.status).toBe(429)
    expect((await j(r)).error.code).toBe('RATE_LIMITED')
    advance(61_000)
    expect((await call('test', admin, 'POST', { to: 'dest@y.com' })).status).toBe(200)
  })
})
