import { afterAll, describe, expect, test } from 'vitest'
import { NODE_MAIL_CAPABILITIES, workerMailCapabilities } from '../src/deps'
import {
  getDecryptedEmailConfig,
  getEmailSettings,
  resolveEmailConfig,
} from '../src/domain/email-settings'
import { sealSecret } from '../src/security/secret-box'
import { closeAll, createTestContext, dialectsUnderTest, loginAs } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const PASSWORD = 'p4ssw0rd-plain-XYZ'
const API_KEY = 're_plain_key_123456'

const smtpBody = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  provider: 'smtp',
  fromName: 'Support',
  fromAddress: 'noreply@x.com',
  replyTo: '',
  smtp: { host: 'smtp.x.com', port: 465, secure: 'tls', username: 'u', password: PASSWORD },
  ...over,
})

describe.each(dialectsUnderTest())('email settings (%s)', (d) => {
  async function setup(caps?: Parameters<typeof createTestContext>[0]['mailCapabilities']) {
    const c = await createTestContext({ dialect: d, mailCapabilities: caps })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const user = await loginAs(c, { id: 2, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 3, email: 'a@x.com', role: 'agent' })
    const req = (path: string, s: { session: string }, method: string, body?: unknown) =>
      c.app.request(`/api/admin/email/${path}`, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    return { ...c, admin, user, agent, req }
  }

  test('GET defaults', async () => {
    const { req, admin } = await setup()
    const r = await req('settings', admin, 'GET')
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({
      enabled: false,
      provider: null,
      fromName: '',
      fromAddress: '',
      replyTo: '',
      smtp: null,
      resendApiKeySet: false,
      available: {
        smtpSecure: ['tls', 'starttls', 'none'],
        resend: true,
        cloudflare: false,
        blockedPorts: [],
      },
    })
  })

  test('GET hides secrets; blank password keeps, null clears', async () => {
    const { req, admin, db, deps, logs } = await setup()
    const r = await req('settings', admin, 'PUT', smtpBody())
    expect(r.status).toBe(200)
    const text = await r.text()
    expect(text).not.toContain(PASSWORD)
    expect(JSON.parse(text).smtp).toEqual({
      host: 'smtp.x.com',
      port: 465,
      secure: 'tls',
      username: 'u',
      passwordSet: true,
    })
    const raw = await db.selectFrom('settings').selectAll().execute()
    expect(JSON.stringify(raw)).not.toContain(PASSWORD)

    // omitted and '' keep it
    for (const password of [undefined, '']) {
      const body = smtpBody()
      body.smtp = { ...body.smtp, password } as never
      const r2 = await req('settings', admin, 'PUT', body)
      expect((await j(r2)).smtp.passwordSet).toBe(true)
    }
    expect((await getDecryptedEmailConfig(deps))?.smtp?.password).toBe(PASSWORD)

    const g = await req('settings', admin, 'GET')
    expect(await g.text()).not.toContain(PASSWORD)

    // null clears
    const body = smtpBody({ enabled: false })
    body.smtp = { ...body.smtp, password: null } as never
    const r3 = await req('settings', admin, 'PUT', body)
    expect((await j(r3)).smtp.passwordSet).toBe(false)
    expect(JSON.stringify(await getEmailSettings(deps))).not.toContain(PASSWORD)
    expect(logs.join('\n')).not.toContain(PASSWORD)
  })

  test('resend key: write-only, keep, clear; required when enabled', async () => {
    const { req, admin, db, deps } = await setup()
    const base = {
      enabled: true,
      provider: 'resend',
      fromName: '',
      fromAddress: 'a@x.com',
      replyTo: '',
      smtp: null,
    }
    const none = await req('settings', admin, 'PUT', base)
    expect(none.status).toBe(422)
    expect((await j(none)).error.code).toBe('VALIDATION_FAILED')

    const ok = await req('settings', admin, 'PUT', { ...base, resendApiKey: API_KEY })
    expect(ok.status).toBe(200)
    const t = await ok.text()
    expect(t).not.toContain(API_KEY)
    expect(JSON.parse(t).resendApiKeySet).toBe(true)
    expect(JSON.stringify(await db.selectFrom('settings').selectAll().execute())).not.toContain(
      API_KEY,
    )
    const keep = await req('settings', admin, 'PUT', base)
    expect((await j(keep)).resendApiKeySet).toBe(true)
    expect((await getDecryptedEmailConfig(deps))?.resendApiKey).toBe(API_KEY)

    const clear = await req('settings', admin, 'PUT', { ...base, resendApiKey: null })
    expect(clear.status).toBe(422)
    const clear2 = await req('settings', admin, 'PUT', {
      ...base,
      enabled: false,
      resendApiKey: null,
    })
    expect((await j(clear2)).resendApiKeySet).toBe(false)
  })

  test('rejects unavailable transport for runtime', async () => {
    const { req, admin } = await setup(workerMailCapabilities(false))
    const none = smtpBody()
    none.smtp = { ...none.smtp, secure: 'none' } as never
    const r = await req('settings', admin, 'PUT', none)
    expect(r.status).toBe(422)
    expect((await j(r)).error.code).toBe('EMAIL_TRANSPORT_UNAVAILABLE')

    const cf = await req('settings', admin, 'PUT', {
      enabled: true,
      provider: 'cloudflare',
      fromName: '',
      fromAddress: 'a@x.com',
      replyTo: '',
      smtp: null,
    })
    expect(cf.status).toBe(422)
    expect((await j(cf)).error.code).toBe('EMAIL_TRANSPORT_UNAVAILABLE')

    // port 25 is blocked on Workers: refused at save, not at the first send
    const p25 = smtpBody()
    p25.smtp = { ...p25.smtp, port: 25, secure: 'starttls' } as never
    const r25 = await req('settings', admin, 'PUT', p25)
    expect(r25.status).toBe(422)
    expect((await j(r25)).error).toMatchObject({
      code: 'EMAIL_TRANSPORT_UNAVAILABLE',
      message: expect.stringContaining('25'),
    })

    const g = await j(await req('settings', admin, 'GET'))
    expect(g.available).toEqual({
      smtpSecure: ['tls', 'starttls'],
      resend: true,
      cloudflare: false,
      blockedPorts: [25],
    })
  })

  test('port 25 is fine on Node', async () => {
    const { req, admin } = await setup(NODE_MAIL_CAPABILITIES)
    const p25 = smtpBody()
    p25.smtp = { ...p25.smtp, port: 25, secure: 'none' } as never
    expect((await req('settings', admin, 'PUT', p25)).status).toBe(200)
    expect(workerMailCapabilities(true)).toEqual({
      smtpSecure: ['tls', 'starttls'],
      cloudflare: true,
      resend: true,
      blockedPorts: [25],
    })
  })

  test('changing the SMTP host or user without a new password clears the stored one (R16)', async () => {
    const { req, admin, deps } = await setup()
    const put = async (smtp: Record<string, unknown>) => {
      const body = smtpBody({ enabled: false })
      body.smtp = { ...body.smtp, password: undefined, ...smtp } as never
      const r = await req('settings', admin, 'PUT', body)
      expect(r.status).toBe(200)
      return (await j(r)).smtp
    }
    expect((await put({ password: PASSWORD })).passwordSet).toBe(true)
    // same host and user, other fields changed: kept
    expect((await put({ port: 587, secure: 'starttls' })).passwordSet).toBe(true)
    // a new host without a password: cleared, so the secret cannot be sent to that host
    expect((await put({ host: 'evil.example' })).passwordSet).toBe(false)
    expect((await getEmailSettings(deps)).smtp?.passwordSealed).toBeNull()
    // a new host with a password: stored
    expect((await put({ host: 'evil.example', password: PASSWORD })).passwordSet).toBe(true)
    // a new user name without a password: cleared too
    expect((await put({ host: 'evil.example', username: 'other' })).passwordSet).toBe(false)
  })

  test('cloudflare allowed when the runtime has it', async () => {
    const { req, admin } = await setup(workerMailCapabilities(true))
    const cf = await req('settings', admin, 'PUT', {
      enabled: true,
      provider: 'cloudflare',
      fromName: '',
      fromAddress: 'a@x.com',
      replyTo: '',
      smtp: null,
    })
    expect(cf.status).toBe(200)
  })

  test('enabled requires provider and from address', async () => {
    const { req, admin } = await setup()
    const base = {
      enabled: true,
      provider: null,
      fromName: '',
      fromAddress: '',
      replyTo: '',
      smtp: null,
    }
    const a = await req('settings', admin, 'PUT', base)
    expect(a.status).toBe(422)
    expect((await j(a)).error.code).toBe('VALIDATION_FAILED')
    const b = await req('settings', admin, 'PUT', smtpBody({ fromAddress: '' }))
    expect(b.status).toBe(422)
    const c = await req('settings', admin, 'PUT', smtpBody({ smtp: null }))
    expect(c.status).toBe(422)
    const e = await req('settings', admin, 'PUT', { ...base, enabled: false })
    expect(e.status).toBe(200)
    const u = await req('settings', admin, 'PUT', { ...base, enabled: false, extra: 1 })
    expect(u.status).toBe(400)
  })

  test('non-admin gets 403', async () => {
    const { req, user, agent } = await setup()
    for (const s of [user, agent]) {
      for (const p of ['settings', 'notifications']) {
        expect((await req(p, s, 'GET')).status).toBe(403)
        expect((await req(p, s, 'PUT', {})).status).toBe(403)
      }
    }
    const anon = await req('settings', { session: 'bad' }, 'GET')
    expect(anon.status).toBe(401)
  })

  test('settings change is audited without secrets', async () => {
    const { req, admin, db } = await setup()
    await req('settings', admin, 'PUT', smtpBody())
    await req('settings', admin, 'PUT', {
      enabled: false,
      provider: 'resend',
      fromName: '',
      fromAddress: '',
      replyTo: '',
      smtp: null,
      resendApiKey: API_KEY,
    })
    await req('notifications', admin, 'PUT', {
      linksEnabled: false,
      coalesceSeconds: 30,
      siteName: 'S',
      openInSiteUrl: 'https://a.test',
      defaultLocale: 'en',
    })
    const rows = await db.selectFrom('auditLogs').selectAll().orderBy('createdAt').execute()
    const email = rows.filter((r) => r.action === 'email.settings')
    const notif = rows.filter((r) => r.action === 'email.notifications')
    expect(email).toHaveLength(2)
    expect(notif).toHaveLength(1)
    const all = JSON.stringify(rows)
    expect(all).not.toContain(PASSWORD)
    expect(all).not.toContain(API_KEY)
    expect(all).not.toContain('v1.')
    expect(JSON.parse(email[0]?.dataJson ?? '{}')).toMatchObject({
      provider: 'smtp',
      passwordSet: true,
    })
    expect(email[0]?.actorId).toBe(admin.userId)
  })

  test('notification settings: defaults, put, bounds', async () => {
    const { req, admin } = await setup()
    const g = await req('notifications', admin, 'GET')
    expect(await j(g)).toEqual({
      linksEnabled: true,
      coalesceSeconds: 120,
      siteName: '工单中心',
      openInSiteUrl: 'https://sub2api.test',
      defaultLocale: 'zh',
    })
    const body = {
      linksEnabled: false,
      coalesceSeconds: 600,
      siteName: 'Desk',
      openInSiteUrl: 'https://x.test/a',
      defaultLocale: 'en',
    }
    const p = await req('notifications', admin, 'PUT', body)
    expect(p.status).toBe(200)
    expect(await j(p)).toEqual(body)
    expect(await (await req('notifications', admin, 'GET')).json()).toEqual(body)
    expect(
      (await req('notifications', admin, 'PUT', { ...body, coalesceSeconds: 601 })).status,
    ).toBe(400)
    expect((await req('notifications', admin, 'PUT', { ...body, extra: 1 })).status).toBe(400)
  })

  test('getDecryptedEmailConfig is null unless enabled and complete', async () => {
    const { req, admin, deps } = await setup()
    expect(await getDecryptedEmailConfig(deps)).toBeNull()
    await req('settings', admin, 'PUT', smtpBody({ enabled: false }))
    expect(await getDecryptedEmailConfig(deps)).toBeNull()
    await req('settings', admin, 'PUT', smtpBody())
    expect(await getDecryptedEmailConfig(deps)).toMatchObject({
      provider: 'smtp',
      fromAddress: 'noreply@x.com',
      smtp: { host: 'smtp.x.com', password: PASSWORD },
    })
  })

  test('exchange stores locale from lang', async () => {
    const c = await setup()
    const ex = async (id: number, lang?: string) => {
      c.sub2api.addUser({ token: `t${id}`, id, email: `e${id}@x.com`, role: 'user' })
      const r = await c.app.request('/api/auth/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: `t${id}`, lang }),
      })
      expect(r.status).toBe(200)
      const b = (await j(r)) as { user: { id: string } }
      return (
        await c.db
          .selectFrom('users')
          .select('locale')
          .where('id', '=', b.user.id)
          .executeTakeFirstOrThrow()
      ).locale
    }
    expect(await ex(10, 'zh-CN')).toBe('zh')
    expect(await ex(11, 'en-US')).toBe('en')
    expect(await ex(12, 'fr')).toBe('en')
    expect(await ex(13)).toBe('zh') // new user: defaultLocale
    expect(await ex(11)).toBe('en') // absent: unchanged
    expect(await ex(10)).toBe('zh')
    expect(await ex(10, 'en')).toBe('en') // given: updated
    await c.req('notifications', c.admin, 'PUT', {
      linksEnabled: true,
      coalesceSeconds: 120,
      siteName: 'S',
      openInSiteUrl: 'https://a.test',
      defaultLocale: 'en',
    })
    expect(await ex(14)).toBe('en')
  })

  test('sealed-secret decrypt failure is logged at most once per hour per process', async () => {
    const { req, admin, deps, db, logs, advance } = await setup()
    await req('settings', admin, 'PUT', smtpBody())
    // a password sealed with another APP_SECRET (e.g. the secret was rotated)
    const row = await db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'email')
      .executeTakeFirstOrThrow()
    const stored = JSON.parse(row.valueJson)
    stored.smtp.passwordSealed = await sealSecret(
      'another-app-secret-another-app-secret-00',
      PASSWORD,
    )
    await db
      .updateTable('settings')
      .set({ valueJson: JSON.stringify(stored) })
      .where('key', '=', 'email')
      .execute()
    const errors = () => logs.filter((l) => l.includes('email secret cannot be opened')).length
    for (let i = 0; i < 5; i++) {
      expect(await resolveEmailConfig(deps)).toMatchObject({ state: 'unusable' })
      advance(60_000)
    }
    expect(errors()).toBe(1)
    advance(3600_000)
    expect(await resolveEmailConfig(deps)).toMatchObject({ state: 'unusable' })
    expect(await resolveEmailConfig(deps)).toMatchObject({ state: 'unusable' })
    expect(errors()).toBe(2)
  })
})
