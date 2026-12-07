import { afterAll, describe, expect, test, vi } from 'vitest'
import { getGeneralSettings } from '../src/domain/general-settings'
import { getLimits, verifyTurnstile } from '../src/domain/limits'
import { getWorkspaceSettings } from '../src/domain/workspace-settings'
import { AppError } from '../src/errors'
import { makePng } from './attachment-fixtures'
import {
  closeAll,
  createTestContext,
  dialectsUnderTest,
  linkSession,
  loginAs,
  seedCategory,
} from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const LIMIT_DEFAULTS = {
  ticketsPerHour: 5,
  maxOpenTickets: 10,
  repliesPerHour: 60,
  uploadsPerDay: 300,
  turnstile: { enabled: false, siteKey: '' },
}
const GENERAL = {
  siteName: 'New Name',
  primaryColor: '#112233',
  defaultLocale: 'en',
  timezone: 'Asia/Shanghai',
  openInSiteUrl: 'https://new.example/',
}
const NOTIFICATIONS = {
  linksEnabled: true,
  coalesceSeconds: 120,
  siteName: 'P3 Site',
  openInSiteUrl: 'https://p3.example/',
  defaultLocale: 'zh',
}
const SECRET = 'turnstile-plain-secret-XYZ'

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2, 3, 4])
const WEBP = Uint8Array.from(
  [...'RIFF']
    .map((c) => c.charCodeAt(0))
    .concat(
      [20, 0, 0, 0],
      [...'WEBPVP8 '].map((c) => c.charCodeAt(0)),
    ),
)
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')

describe.each(dialectsUnderTest())('workspace settings (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const user = await loginAs(c, { id: 2, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 3, email: 'a@x.com', role: 'agent' })
    const call = (
      s: { session: string } | null,
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) =>
      c.app.request(path, {
        method,
        headers: {
          ...(s ? { authorization: `Bearer ${s.session}` } : {}),
          ...(body instanceof Uint8Array ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        body:
          body === undefined
            ? undefined
            : body instanceof Uint8Array
              ? (body as BodyInit)
              : JSON.stringify(body),
      })
    const putLimits = async (patch: Record<string, unknown>) => {
      const r = await call(admin, 'PUT', '/api/admin/settings/limits', {
        ...LIMIT_DEFAULTS,
        ...patch,
      })
      expect(r.status).toBe(200)
      return j(r)
    }
    const putLogo = (bytes: Uint8Array, type: string) =>
      call(admin, 'PUT', '/api/admin/settings/general/logo', bytes, { 'content-type': type })
    return { ...c, admin, user, agent, call, putLimits, putLogo }
  }

  test('general settings round trip; siteName falls back to email.notifications.siteName', async () => {
    const { deps, db, call, admin } = await setup()
    expect((await call(admin, 'PUT', '/api/admin/email/notifications', NOTIFICATIONS)).status).toBe(
      200,
    )
    expect((await getGeneralSettings(deps)).siteName).toBe('P3 Site')
    const before = await call(admin, 'GET', '/api/admin/settings/general')
    expect(before.status).toBe(200)
    expect(await j(before)).toEqual({
      siteName: 'P3 Site',
      primaryColor: '#14b8a6',
      defaultLocale: 'zh',
      timezone: 'UTC',
      openInSiteUrl: 'https://p3.example/',
      hasLogo: false,
      sub2apiBaseUrl: 'https://sub2api.test',
    })

    const put = await call(admin, 'PUT', '/api/admin/settings/general', GENERAL)
    expect(put.status).toBe(200)
    expect(await j(put)).toEqual({
      ...GENERAL,
      hasLogo: false,
      sub2apiBaseUrl: 'https://sub2api.test',
    })
    expect(await getGeneralSettings(deps)).toEqual({ ...GENERAL, logo: null, logoHash: null })

    // P3 endpoint: reads siteName/openInSiteUrl from general; values PUT there are ignored.
    const notif = await j(await call(admin, 'GET', '/api/admin/email/notifications'))
    expect(notif).toMatchObject({ siteName: 'New Name', openInSiteUrl: 'https://new.example/' })
    const ignored = await call(admin, 'PUT', '/api/admin/email/notifications', {
      ...NOTIFICATIONS,
      siteName: 'Ignored',
      openInSiteUrl: 'https://ignored.example/',
      coalesceSeconds: 60,
    })
    expect(ignored.status).toBe(200)
    expect(await j(ignored)).toMatchObject({
      siteName: 'New Name',
      openInSiteUrl: 'https://new.example/',
      coalesceSeconds: 60,
    })
    expect(await j(await call(admin, 'GET', '/api/admin/email/notifications'))).toMatchObject({
      siteName: 'New Name',
      coalesceSeconds: 60,
    })

    // '' means "the sub2api address".
    expect(
      (await call(admin, 'PUT', '/api/admin/settings/general', { ...GENERAL, openInSiteUrl: '' }))
        .status,
    ).toBe(200)
    expect(
      (await j(await call(admin, 'GET', '/api/admin/email/notifications'))).openInSiteUrl,
    ).toBe('https://sub2api.test')
    expect((await j(await call(null, 'GET', '/api/public/site'))).openInSiteUrl).toBe(
      'https://sub2api.test',
    )

    for (const bad of [
      { ...GENERAL, timezone: 'Mars/Olympus' },
      { ...GENERAL, primaryColor: 'blue' },
      { ...GENERAL, siteName: '' },
      { ...GENERAL, defaultLocale: 'fr' },
      { ...GENERAL, extra: 1 },
      { siteName: 'x' },
    ]) {
      const r = await call(admin, 'PUT', '/api/admin/settings/general', bad)
      expect(r.status).toBe(400)
      expect((await j(r)).error.code).toBe('VALIDATION_FAILED')
    }

    const audits = await db
      .selectFrom('auditLogs')
      .select(['action', 'targetId', 'dataJson'])
      .where('targetId', '=', 'general')
      .execute()
    expect(audits).toHaveLength(2)
    for (const a of audits) {
      expect(a.action).toBe('settings.update')
      expect(JSON.parse(a.dataJson as string)).toEqual({ key: 'general' })
    }
  })

  test('general settings fall back field by field on a bad row', async () => {
    const { deps, db } = await setup()
    const put = (valueJson: string) =>
      db
        .insertInto('settings')
        .values({ key: 'general', valueJson, updatedAt: 1 })
        .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson }))
        .execute()
    await put('{not json')
    expect(await getGeneralSettings(deps)).toEqual({
      siteName: '工单中心',
      primaryColor: '#14b8a6',
      defaultLocale: 'zh',
      timezone: 'UTC',
      // no explicit P3 address: '' ("the sub2api address"), never the literal SUB2API_BASE_URL
      openInSiteUrl: '',
      logo: null,
      logoHash: null,
    })
    await put(JSON.stringify({ ...GENERAL, timezone: 'Nowhere/Land', logo: 42 }))
    expect(await getGeneralSettings(deps)).toEqual({
      ...GENERAL,
      timezone: 'UTC',
      logo: null,
      logoHash: null,
    })
  })

  test('logo rejects svg and oversize; served with etag', async () => {
    const { call, admin, putLogo } = await setup()
    for (const [bytes, type] of [
      [SVG, 'image/svg+xml'],
      [SVG, 'image/png'],
      [makePng(100 * 1024), 'image/png'], // > 100 KB
      [makePng(), 'image/jpeg'], // declared type must match the bytes
      [makePng(), 'application/octet-stream'],
      [new Uint8Array(0), 'image/png'],
    ] as const) {
      const r = await putLogo(bytes, type)
      expect(r.status).toBe(422)
      expect((await j(r)).error.code).toBe('LOGO_INVALID')
    }
    const atLimit = new Uint8Array(100 * 1024)
    atLimit.set(makePng())
    expect((await putLogo(atLimit, 'image/png')).status).toBe(200)
    expect((await putLogo(Uint8Array.from([...atLimit, 0]), 'image/png')).status).toBe(422)

    expect((await call(null, 'GET', '/api/public/logo')).status).toBe(200)
    const png = makePng(10)
    const ok = await putLogo(png, 'image/png')
    expect(ok.status).toBe(200)
    expect((await j(ok)).hasLogo).toBe(true)

    const logo = await call(null, 'GET', '/api/public/logo')
    expect(logo.status).toBe(200)
    expect(logo.headers.get('content-type')).toBe('image/png')
    expect(logo.headers.get('cache-control')).toBe('public, max-age=3600')
    const etag = logo.headers.get('etag') as string
    expect(etag).toMatch(/^"[0-9a-f]+"$/)
    expect(new Uint8Array(await logo.arrayBuffer())).toEqual(png)
    const again = await call(null, 'GET', '/api/public/logo', undefined, { 'if-none-match': etag })
    expect(again.status).toBe(304)
    expect(again.headers.get('etag')).toBe(etag)
    expect(
      (await call(null, 'GET', '/api/public/logo', undefined, { 'if-none-match': '"other"' }))
        .status,
    ).toBe(200)

    const site = await j(await call(null, 'GET', '/api/public/site'))
    expect(site.logoUrl).toMatch(/^\/api\/public\/logo\?v=[0-9a-f]{8}$/)
    expect(etag.slice(1, 9)).toBe(site.logoUrl.slice(-8))

    // Saving general keeps the logo; JPEG and WebP are accepted too.
    expect((await call(admin, 'PUT', '/api/admin/settings/general', GENERAL)).status).toBe(200)
    expect((await j(await call(admin, 'GET', '/api/admin/settings/general'))).hasLogo).toBe(true)
    expect((await putLogo(JPEG, 'image/jpeg')).status).toBe(200)
    expect((await call(null, 'GET', '/api/public/logo')).headers.get('content-type')).toBe(
      'image/jpeg',
    )
    expect((await putLogo(WEBP, 'image/webp; charset=binary')).status).toBe(200)
    expect((await j(await call(null, 'GET', '/api/public/site'))).logoUrl).not.toBe(site.logoUrl)

    const del = await call(admin, 'DELETE', '/api/admin/settings/general/logo')
    expect(del.status).toBe(200)
    expect((await j(del)).hasLogo).toBe(false)
    expect((await call(null, 'GET', '/api/public/logo')).status).toBe(404)
    expect((await j(await call(null, 'GET', '/api/public/site'))).logoUrl).toBeNull()
    expect((await j(await call(admin, 'GET', '/api/admin/settings/general'))).siteName).toBe(
      'New Name',
    )
  })

  test('a logo-only save freezes neither the site name nor the open-in-site address', async () => {
    const { deps, call, admin, putLogo } = await setup()
    const notif = (patch: Record<string, unknown>) =>
      call(admin, 'PUT', '/api/admin/email/notifications', { ...NOTIFICATIONS, ...patch })
    // the P3 page holds the default address (SUB2API_BASE_URL): general reads '' for it
    expect((await notif({ openInSiteUrl: 'https://sub2api.test' })).status).toBe(200)
    expect((await getGeneralSettings(deps)).openInSiteUrl).toBe('')
    expect((await putLogo(makePng(10), 'image/png')).status).toBe(200)
    const stored = await deps.db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'general')
      .executeTakeFirstOrThrow()
    expect(Object.keys(JSON.parse(stored.valueJson)).sort()).toEqual(['logo', 'logoHash'])
    // the P3 page still decides name and address until the general page is saved
    expect(
      (await notif({ siteName: 'Renamed', openInSiteUrl: 'https://p3-new.example/' })).status,
    ).toBe(200)
    expect(await j(await call(admin, 'GET', '/api/admin/settings/general'))).toMatchObject({
      siteName: 'Renamed',
      openInSiteUrl: 'https://p3-new.example/',
      hasLogo: true,
    })
    expect(await j(await call(null, 'GET', '/api/public/site'))).toMatchObject({
      siteName: 'Renamed',
      openInSiteUrl: 'https://p3-new.example/',
    })
    // deleting the logo does not freeze them either
    expect((await call(admin, 'DELETE', '/api/admin/settings/general/logo')).status).toBe(200)
    expect((await notif({ siteName: 'Again' })).status).toBe(200)
    expect((await getGeneralSettings(deps)).siteName).toBe('Again')
    // the first full save of the general page stores '' for "the sub2api address", not the URL
    expect((await notif({ openInSiteUrl: 'https://sub2api.test' })).status).toBe(200)
    const dto = await j(await call(admin, 'GET', '/api/admin/settings/general'))
    const { hasLogo: _h, sub2apiBaseUrl: _s, ...body } = dto
    expect((await call(admin, 'PUT', '/api/admin/settings/general', body)).status).toBe(200)
    const saved = await deps.db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'general')
      .executeTakeFirstOrThrow()
    expect(JSON.parse(saved.valueJson).openInSiteUrl).toBe('')
  })

  test('/public/site decrypts nothing and does not hash the logo per request', async () => {
    const { call, putLimits, putLogo } = await setup()
    await putLimits({ turnstile: { enabled: true, siteKey: 'site-key', secretKey: SECRET } })
    expect((await putLogo(makePng(10), 'image/png')).status).toBe(200)
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt')
    const digest = vi.spyOn(crypto.subtle, 'digest')
    try {
      const site = await j(await call(null, 'GET', '/api/public/site'))
      expect(site.turnstileSiteKey).toBe('site-key')
      expect(site.logoUrl).toMatch(/^\/api\/public\/logo\?v=[0-9a-f]{8}$/)
      const etag = (await call(null, 'GET', '/api/public/logo')).headers.get('etag')
      expect(etag?.slice(1, 9)).toBe(site.logoUrl.slice(-8))
      expect(decrypt).not.toHaveBeenCalled()
      expect(digest).not.toHaveBeenCalled()
    } finally {
      decrypt.mockRestore()
      digest.mockRestore()
    }
  })

  test('limits are configurable and validation failures do not consume quota', async () => {
    const c = await setup()
    const { call, admin, user, agent, putLimits } = c
    expect(await j(await call(admin, 'GET', '/api/admin/settings/limits'))).toEqual({
      ...LIMIT_DEFAULTS,
      turnstile: { enabled: false, siteKey: '', secretKeySet: false },
    })
    const categoryId = await seedCategory(c)
    const create = (s: { session: string }, body: Record<string, unknown> = {}) =>
      call(s, 'POST', '/api/tickets', { subject: 'Help', categoryId, body: 'text', ...body })

    await putLimits({ ticketsPerHour: 2 })
    for (let i = 0; i < 3; i++) {
      expect((await create(user, { subject: undefined })).status).toBe(400)
    }
    expect((await create(user, { categoryId: 'nope' })).status).toBe(422)
    const first = await create(user)
    expect(first.status).toBe(201)
    expect((await create(user)).status).toBe(201)
    const limited = await create(user)
    expect(limited.status).toBe(429)
    expect((await j(limited)).error.code).toBe('RATE_LIMITED')

    // maxOpenTickets
    await putLimits({ ticketsPerHour: 100, maxOpenTickets: 3 })
    expect((await create(user)).status).toBe(201)
    const tooMany = await create(user)
    expect(tooMany.status).toBe(409)
    expect((await j(tooMany)).error.code).toBe('TOO_MANY_OPEN')

    // repliesPerHour (requester replies only)
    await putLimits({ repliesPerHour: 2 })
    const n = (await j(first)).number
    const reply = (s: { session: string }) =>
      call(s, 'POST', `/api/tickets/${n}/messages`, { body: 'more' })
    expect((await call(user, 'POST', `/api/tickets/${n}/messages`, { body: '' })).status).toBe(400)
    expect((await reply(user)).status).toBe(201)
    expect((await reply(user)).status).toBe(201)
    expect((await reply(user)).status).toBe(429)
    expect((await reply(agent)).status).toBe(201)

    // uploadsPerDay
    await putLimits({ uploadsPerDay: 1 })
    const upload = () =>
      call(user, 'POST', '/api/attachments', makePng(), { 'content-type': 'image/png' })
    expect((await upload()).status).toBe(201)
    const upLimited = await upload()
    expect(upLimited.status).toBe(429)
    expect((await j(upLimited)).error.code).toBe('RATE_LIMITED')

    for (const bad of [
      { ticketsPerHour: 0 },
      { ticketsPerHour: 101 },
      { maxOpenTickets: 101 },
      { repliesPerHour: 1001 },
      { uploadsPerDay: 0 },
      { extra: true },
    ]) {
      const r = await call(admin, 'PUT', '/api/admin/settings/limits', {
        ...LIMIT_DEFAULTS,
        ...bad,
      })
      expect(r.status).toBe(400)
    }
  })

  test('limits dto hides turnstile secret; enabling without keys is 422', async () => {
    const { deps, db, call, admin, putLimits } = await setup()
    const putT = (turnstile: Record<string, unknown>) =>
      call(admin, 'PUT', '/api/admin/settings/limits', { ...LIMIT_DEFAULTS, turnstile })
    for (const t of [
      { enabled: true, siteKey: '', secretKey: SECRET },
      { enabled: true, siteKey: 'site-key' },
      { enabled: true, siteKey: 'site-key', secretKey: '' },
    ]) {
      const r = await putT(t)
      expect(r.status).toBe(422)
      expect((await j(r)).error.code).toBe('TURNSTILE_INCOMPLETE')
    }

    const saved = await putLimits({
      turnstile: { enabled: true, siteKey: 'site-key', secretKey: SECRET },
    })
    expect(saved.turnstile).toEqual({ enabled: true, siteKey: 'site-key', secretKeySet: true })
    expect(JSON.stringify(saved)).not.toContain(SECRET)
    const got = await j(await call(admin, 'GET', '/api/admin/settings/limits'))
    expect(got.turnstile).toEqual({ enabled: true, siteKey: 'site-key', secretKeySet: true })
    const row = await db
      .selectFrom('settings')
      .selectAll()
      .where('key', '=', 'limits')
      .executeTakeFirstOrThrow()
    expect(row.valueJson).not.toContain(SECRET)
    expect((await getLimits(deps)).turnstile.secretKey).toBe(SECRET)

    // Omitted or '' keeps the secret; null clears it (refused while enabled).
    expect(
      (await j(await putT({ enabled: true, siteKey: 'site-key' }))).turnstile.secretKeySet,
    ).toBe(true)
    expect(
      (await j(await putT({ enabled: true, siteKey: 'k2', secretKey: '' }))).turnstile.secretKeySet,
    ).toBe(true)
    expect((await getLimits(deps)).turnstile.secretKey).toBe(SECRET)
    expect((await putT({ enabled: true, siteKey: 'k2', secretKey: null })).status).toBe(422)
    const cleared = await j(await putT({ enabled: false, siteKey: 'k2', secretKey: null }))
    expect(cleared.turnstile).toEqual({ enabled: false, siteKey: 'k2', secretKeySet: false })
    expect((await getLimits(deps)).turnstile.secretKey).toBeNull()

    const audits = await db
      .selectFrom('auditLogs')
      .selectAll()
      .where('targetId', '=', 'limits')
      .execute()
    expect(audits.length).toBeGreaterThan(0)
    for (const a of audits) {
      expect(a.action).toBe('settings.update')
      expect(JSON.parse(a.dataJson as string)).toEqual({ key: 'limits' })
    }
  })

  test('limits fall back to defaults on a bad row', async () => {
    const { deps, db } = await setup()
    await db
      .insertInto('settings')
      .values({ key: 'limits', valueJson: '{"ticketsPerHour":0', updatedAt: 1 })
      .execute()
    expect(await getLimits(deps)).toEqual({
      ...LIMIT_DEFAULTS,
      turnstile: { enabled: false, siteKey: '', secretKey: null },
    })
    await db
      .updateTable('settings')
      .set({ valueJson: JSON.stringify({ ticketsPerHour: 0, repliesPerHour: 7 }) })
      .execute()
    expect((await getLimits(deps)).ticketsPerHour).toBe(5)
    expect((await getLimits(deps)).repliesPerHour).toBe(7)
  })

  test('verifyTurnstile posts the form to siteverify and maps failures', async () => {
    const { deps, putLimits } = await setup()
    const calls: { url: string; init: RequestInit }[] = []
    let respond: () => Promise<Response> = async () => Response.json({ success: true })
    const d = {
      ...deps,
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init })
        return respond()
      }) as typeof fetch,
    }
    const code = async (p: Promise<void>) => {
      try {
        await p
        return 'ok'
      } catch (e) {
        if (!(e instanceof AppError)) throw e
        return `${e.status} ${e.code}`
      }
    }

    // Disabled: nothing to check.
    expect(await code(verifyTurnstile(d, '', null))).toBe('ok')
    expect(calls).toHaveLength(0)

    await putLimits({ turnstile: { enabled: true, siteKey: 'site-key', secretKey: SECRET } })
    expect(await code(verifyTurnstile(d, 'tok-1', '203.0.113.9'))).toBe('ok')
    expect(calls).toHaveLength(1)
    const call = calls[0] as { url: string; init: RequestInit }
    expect(call.url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify')
    expect(call.init.method).toBe('POST')
    expect(new Headers(call.init.headers).get('content-type')).toBe(
      'application/x-www-form-urlencoded',
    )
    expect(call.init.signal).toBeInstanceOf(AbortSignal)
    const form = new URLSearchParams(call.init.body as string)
    expect(Object.fromEntries(form)).toEqual({
      secret: SECRET,
      response: 'tok-1',
      remoteip: '203.0.113.9',
    })

    expect(await code(verifyTurnstile(d, 'tok-2', null))).toBe('ok')
    expect(new URLSearchParams(calls[1]?.init.body as string).has('remoteip')).toBe(false)

    expect(await code(verifyTurnstile(d, '', '1.2.3.4'))).toBe('400 TURNSTILE_FAILED')
    expect(calls).toHaveLength(2) // a missing token is refused without asking

    respond = async () =>
      Response.json({ success: false, 'error-codes': ['invalid-input-response'] })
    expect(await code(verifyTurnstile(d, 'bad', null))).toBe('400 TURNSTILE_FAILED')
    respond = async () => Response.json({ success: 'true' })
    expect(await code(verifyTurnstile(d, 'bad', null))).toBe('400 TURNSTILE_FAILED')
    respond = async () => new Response('oops', { status: 502 })
    expect(await code(verifyTurnstile(d, 'x', null))).toBe('503 TURNSTILE_UNAVAILABLE')
    respond = async () => new Response('not json', { status: 200 })
    expect(await code(verifyTurnstile(d, 'x', null))).toBe('503 TURNSTILE_UNAVAILABLE')
    respond = async () => {
      throw new TypeError('network down')
    }
    expect(await code(verifyTurnstile(d, 'x', null))).toBe('503 TURNSTILE_UNAVAILABLE')
    respond = async () => {
      throw new DOMException('timed out', 'TimeoutError')
    }
    expect(await code(verifyTurnstile(d, 'x', null))).toBe('503 TURNSTILE_UNAVAILABLE')
  })

  test('public site exposes branding and turnstile site key only when enabled', async () => {
    const { call, admin, putLimits } = await setup()
    const r = await call(null, 'GET', '/api/public/site')
    expect(r.status).toBe(200)
    expect(r.headers.get('cache-control')).toBe('public, max-age=60')
    expect(await j(r)).toEqual({
      siteName: '工单中心',
      openInSiteUrl: 'https://sub2api.test',
      logoUrl: null,
      primaryColor: '#14b8a6',
      defaultLocale: 'zh',
      turnstileSiteKey: null,
    })
    expect((await call(admin, 'PUT', '/api/admin/settings/general', GENERAL)).status).toBe(200)
    await putLimits({ turnstile: { enabled: false, siteKey: 'site-key', secretKey: SECRET } })
    const off = await j(await call(null, 'GET', '/api/public/site'))
    expect(off).toEqual({
      siteName: 'New Name',
      openInSiteUrl: 'https://new.example/',
      logoUrl: null,
      primaryColor: '#112233',
      defaultLocale: 'en',
      turnstileSiteKey: null,
    })
    await putLimits({ turnstile: { enabled: true, siteKey: 'site-key' } })
    const on = await j(await call(null, 'GET', '/api/public/site'))
    expect(on.turnstileSiteKey).toBe('site-key')
    expect(JSON.stringify(on)).not.toContain(SECRET)
  })

  test('workspace settings round trip', async () => {
    const { deps, db, call, admin } = await setup()
    expect(await j(await call(admin, 'GET', '/api/admin/settings/workspace'))).toEqual({
      agentVisibility: 'all',
    })
    const put = await call(admin, 'PUT', '/api/admin/settings/workspace', {
      agentVisibility: 'assigned_and_unassigned',
    })
    expect(put.status).toBe(200)
    expect(await j(put)).toEqual({ agentVisibility: 'assigned_and_unassigned' })
    expect(await getWorkspaceSettings(deps)).toEqual({ agentVisibility: 'assigned_and_unassigned' })
    expect(
      (await call(admin, 'PUT', '/api/admin/settings/workspace', { agentVisibility: 'mine' }))
        .status,
    ).toBe(400)
    await db
      .updateTable('settings')
      .set({ valueJson: '{"agentVisibility":"mine"}' })
      .where('key', '=', 'workspace')
      .execute()
    expect(await getWorkspaceSettings(deps)).toEqual({ agentVisibility: 'all' })
  })

  test('non-admin gets 403 on every /admin/settings route; link session gets 403', async () => {
    const c = await setup()
    const { call, admin, user, agent } = c
    const categoryId = await seedCategory(c)
    const t = await j(
      await call(user, 'POST', '/api/tickets', { subject: 'Help', categoryId, body: 'text' }),
    )
    const link = await linkSession(c, { ticketId: t.id, number: t.number, userId: admin.userId })
    const routes: [string, string, unknown][] = [
      ['GET', '/api/admin/settings/general', undefined],
      ['PUT', '/api/admin/settings/general', GENERAL],
      ['PUT', '/api/admin/settings/general/logo', makePng()],
      ['DELETE', '/api/admin/settings/general/logo', undefined],
      ['GET', '/api/admin/settings/limits', undefined],
      ['PUT', '/api/admin/settings/limits', LIMIT_DEFAULTS],
      ['GET', '/api/admin/settings/workspace', undefined],
      ['PUT', '/api/admin/settings/workspace', { agentVisibility: 'all' }],
    ]
    for (const [method, path, body] of routes) {
      const headers: Record<string, string> =
        body instanceof Uint8Array ? { 'content-type': 'image/png' } : {}
      for (const s of [user, agent]) {
        const r = await call(s, method, path, body, headers)
        expect(r.status, `${method} ${path}`).toBe(403)
        expect((await j(r)).error.code).toBe('FORBIDDEN')
      }
      const scoped = await call(link, method, path, body, headers)
      expect(scoped.status, `${method} ${path} (link)`).toBe(403)
      expect((await j(scoped)).error.code).toBe('SCOPE_RESTRICTED')
      expect((await call(null, method, path, body, headers)).status).toBe(401)
    }
  })
})
