import { afterAll, describe, expect, test } from 'vitest'
import { getLimits } from '../src/domain/limits'
import { securityHeaderValues } from '../src/security/headers'
import { makePng } from './attachment-fixtures'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()
const SECRET = 'ts-secret-XYZ'
const LIMITS = {
  ticketsPerHour: 2,
  maxOpenTickets: 10,
  repliesPerHour: 60,
  uploadsPerDay: 300,
  turnstile: { enabled: true, siteKey: 'site', secretKey: SECRET },
}

describe.each(dialectsUnderTest())('turnstile on ticket creation (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const user = await loginAs(c, { id: 2, email: 'u@x.com' })
    const categoryId = await seedCategory(c)
    const siteverify: { form: URLSearchParams }[] = []
    let respond: () => Response = () => Response.json({ success: true })
    const realFetch = c.deps.fetch
    ;(c.deps as { fetch: typeof fetch }).fetch = (async (url: string, init: RequestInit) => {
      if (String(url).startsWith('https://challenges.cloudflare.com/')) {
        siteverify.push({ form: new URLSearchParams(String(init.body)) })
        return respond()
      }
      return realFetch(url, init)
    }) as typeof fetch
    const call = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const putLimits = async (patch: Record<string, unknown> = {}) =>
      expect(
        (await call(admin, 'PUT', '/api/admin/settings/limits', { ...LIMITS, ...patch })).status,
      ).toBe(200)
    const create = (body: Record<string, unknown> = {}) =>
      call(user, 'POST', '/api/tickets', { subject: 'Help', categoryId, body: 'text', ...body })
    const count = async () =>
      Number(
        (
          await c.db
            .selectFrom('tickets')
            .select((eb) => eb.fn.countAll().as('n'))
            .executeTakeFirstOrThrow()
        ).n,
      )
    return {
      ...c,
      admin,
      user,
      call,
      putLimits,
      create,
      count,
      siteverify,
      setRespond: (f: () => Response) => (respond = f),
    }
  }

  test('turnstile off: create works without token', async () => {
    const { create, siteverify } = await setup()
    expect((await create()).status).toBe(201)
    expect(siteverify).toHaveLength(0)
  })

  test('turnstile on: missing/bad token 400, good token 201 with form fields', async () => {
    const { create, putLimits, siteverify, setRespond } = await setup()
    await putLimits()
    const missing = await create()
    expect(missing.status).toBe(400)
    expect((await j(missing)).error.code).toBe('TURNSTILE_FAILED')
    setRespond(() => Response.json({ success: false }))
    const bad = await create({ turnstileToken: 'bad' })
    expect(bad.status).toBe(400)
    expect((await j(bad)).error.code).toBe('TURNSTILE_FAILED')
    setRespond(() => Response.json({ success: true }))
    const ok = await create({ turnstileToken: 'good' })
    expect(ok.status).toBe(201)
    const last = siteverify.at(-1)?.form
    expect(last?.get('secret')).toBe(SECRET)
    expect(last?.get('response')).toBe('good')
    // Test requests have no socket address, so the Node default source yields 'unknown'.
    expect(last?.has('remoteip')).toBe(true)
  })

  test('remoteip is the client ip helper result', async () => {
    const c = await createTestContext({ dialect: d, clientIpSource: 'cf-connecting-ip' })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const user = await loginAs(c, { id: 2, email: 'u@x.com' })
    const categoryId = await seedCategory(c)
    const seen: string[] = []
    const realFetch = c.deps.fetch
    ;(c.deps as { fetch: typeof fetch }).fetch = (async (url: string, init: RequestInit) => {
      if (String(url).startsWith('https://challenges.cloudflare.com/')) {
        seen.push(new URLSearchParams(String(init.body)).get('remoteip') ?? '')
        return Response.json({ success: true })
      }
      return realFetch(url, init)
    }) as typeof fetch
    const h = (s: { session: string }) => ({
      authorization: `Bearer ${s.session}`,
      'content-type': 'application/json',
    })
    await c.app.request('/api/admin/settings/limits', {
      method: 'PUT',
      headers: h(admin),
      body: JSON.stringify(LIMITS),
    })
    const r = await c.app.request('/api/tickets', {
      method: 'POST',
      headers: { ...h(user), 'cf-connecting-ip': '203.0.113.7' },
      body: JSON.stringify({ subject: 'Help', categoryId, body: 'text', turnstileToken: 't' }),
    })
    expect(r.status).toBe(201)
    expect(seen).toEqual(['203.0.113.7'])
  })

  test('siteverify unreachable or 5xx: 503, no ticket, no quota used', async () => {
    const { create, putLimits, setRespond, count, deps } = await setup()
    await putLimits({ ticketsPerHour: 1 })
    setRespond(() => new Response('boom', { status: 502 }))
    const r = await create({ turnstileToken: 't' })
    expect(r.status).toBe(503)
    expect((await j(r)).error.code).toBe('TURNSTILE_UNAVAILABLE')
    setRespond(() => {
      throw new TypeError('network down')
    })
    expect((await create({ turnstileToken: 't' })).status).toBe(503)
    // failed checks (400 too) did not consume the single hourly slot
    expect((await create({ turnstileToken: '' })).status).toBe(400)
    expect(await count()).toBe(0)
    setRespond(() => Response.json({ success: true }))
    expect((await create({ turnstileToken: 't' })).status).toBe(201)
    expect((await create({ turnstileToken: 't' })).status).toBe(429)
    expect(deps).toBeDefined()
  })

  test('TOO_MANY_OPEN does not consume hourly quota', async () => {
    const { create, putLimits, call, user } = await setup()
    await putLimits({
      turnstile: { enabled: false, siteKey: '', secretKey: null },
      ticketsPerHour: 3,
      maxOpenTickets: 1,
    })
    expect((await create()).status).toBe(201)
    for (let i = 0; i < 5; i++) expect((await create()).status).toBe(409)
    expect(user).toBeDefined()
    await call(user, 'POST', '/api/tickets/1/close')
    // 1 created + 0 consumed by refusals: two more fit in the quota of 3
    expect((await create()).status).toBe(201)
  })

  test('CSP allows challenges.cloudflare.com for script-src and frame-src', () => {
    const csp = securityHeaderValues('https://sub2api.test')['Content-Security-Policy']
    expect(csp).toMatch(/script-src 'self' https:\/\/challenges\.cloudflare\.com/)
    expect(csp).toMatch(/frame-src https:\/\/challenges\.cloudflare\.com/)
  })

  test('secretKeySet follows sealed presence, also when the secret cannot be opened (M2)', async () => {
    const { call, admin, deps, putLimits, db } = await setup()
    await putLimits()
    // A stored secret that no longer opens (APP_SECRET changed) still counts as set.
    const row = await db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'limits')
      .executeTakeFirstOrThrow()
    const v = JSON.parse(row.valueJson)
    v.turnstile.secretKeySealed = 'garbage'
    await db
      .updateTable('settings')
      .set({ valueJson: JSON.stringify(v) })
      .where('key', '=', 'limits')
      .execute()
    expect((await getLimits(deps)).turnstile.secretKey).toBeNull()
    const got = await j(await call(admin, 'GET', '/api/admin/settings/limits'))
    expect(got.turnstile.secretKeySet).toBe(true)
  })

  test('logo over the global body limit is 422 LOGO_INVALID, not 413 (M3)', async () => {
    const { app, admin } = await setup()
    const put = (bytes: Uint8Array) =>
      app.request('/api/admin/settings/general/logo', {
        method: 'PUT',
        headers: { authorization: `Bearer ${admin.session}`, 'content-type': 'image/png' },
        body: bytes as BodyInit,
      })
    for (const size of [100 * 1024 + 1, 300 * 1024]) {
      const big = new Uint8Array(size)
      big.set(makePng())
      const r = await put(big)
      expect(r.status).toBe(422)
      expect((await j(r)).error.code).toBe('LOGO_INVALID')
    }
    expect((await put(makePng())).status).toBe(200)
  })
})
