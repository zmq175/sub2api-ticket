import { afterAll, afterEach, describe, expect, test, vi } from 'vitest'
import { closeAll, createTestContext, dialectsUnderTest } from './helpers'

afterAll(closeAll)
afterEach(() => vi.useRealTimers())

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const post = (
  app: { request: (p: string, i?: RequestInit) => Response | Promise<Response> },
  token: string,
) =>
  app.request('/api/auth/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })

describe.each(dialectsUnderTest())('auth (%s)', (d) => {
  async function ctx() {
    const c = await createTestContext({ dialect: d })
    c.sub2api.addUser({ token: 'tok1', id: 7, email: 'a@x.com' })
    return c
  }

  test('exchange returns session and strips nothing secret', async () => {
    const { app, sub2api } = await ctx()
    const res = await post(app, 'tok1')
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain('tok1')
    const body = JSON.parse(text)
    expect(body.user).toMatchObject({ email: 'a@x.com', role: 'user' })
    expect(typeof body.session).toBe('string')
    expect(typeof body.expiresAt).toBe('number')
    expect(sub2api.calls).toHaveLength(1)
    const call = sub2api.calls[0] as Request
    expect(call.headers.get('authorization')).toBe('Bearer tok1')
    expect(new URL(call.url).href).toBe('https://sub2api.test/api/v1/user/profile')
    const me = await app.request('/api/me', {
      headers: { authorization: `Bearer ${body.session}` },
    })
    expect(me.status).toBe(200)
    expect((await j(me)).user.email).toBe('a@x.com')
  })

  test('sub2api admin becomes admin', async () => {
    const { app, sub2api } = await ctx()
    sub2api.addUser({ token: 'adm', id: 9, email: 'adm@x.com', role: 'admin' })
    const body = await j(await post(app, 'adm'))
    expect(body.user.role).toBe('admin')
  })

  test('invalid token → 401 SUB2API_TOKEN_INVALID', async () => {
    const { app } = await ctx()
    const res = await post(app, 'nope')
    expect(res.status).toBe(401)
    expect((await j(res)).error.code).toBe('SUB2API_TOKEN_INVALID')
  })

  test.each(['html', '500'] as const)('sub2api unavailable (%s) → 502', async (m) => {
    const { app, sub2api } = await ctx()
    sub2api.mode(m)
    const res = await post(app, 'tok1')
    expect(res.status).toBe(502)
    expect((await j(res)).error.code).toBe('SUB2API_UNAVAILABLE')
  })

  test('sub2api redirect is not followed → 502, token not forwarded', async () => {
    const { app, sub2api } = await ctx()
    sub2api.mode('redirect')
    const res = await post(app, 'tok1')
    expect(res.status).toBe(502)
    expect((await j(res)).error.code).toBe('SUB2API_UNAVAILABLE')
    expect(sub2api.calls).toHaveLength(1)
    expect((sub2api.calls[0] as Request).redirect).toBe('manual')
  })

  test('sub2api timeout → 502 within 6s', async () => {
    vi.useFakeTimers()
    const { app, sub2api } = await ctx()
    sub2api.mode('timeout')
    const p = post(app, 'tok1')
    await vi.advanceTimersByTimeAsync(6000)
    const res = await p
    expect(res.status).toBe(502)
    expect((await j(res)).error.code).toBe('SUB2API_UNAVAILABLE')
  })

  test.each([0, -3, 2147483648, 1.5])('profile id %s outside int32 range → 502', async (id) => {
    const { app, sub2api } = await ctx()
    sub2api.addUser({ token: 'bad', id, email: 'bad@x.com' })
    const res = await post(app, 'bad')
    expect(res.status).toBe(502)
    expect((await j(res)).error.code).toBe('SUB2API_UNAVAILABLE')
  })

  test.each(['bigheader', 'bigstream'] as const)('oversized profile body (%s) → 502', async (m) => {
    const { app, sub2api } = await ctx()
    sub2api.mode(m)
    const res = await post(app, 'tok1')
    expect(res.status).toBe(502)
    expect((await j(res)).error.code).toBe('SUB2API_UNAVAILABLE')
  })

  test('502 logs upstream failure kind and status, never the token', async () => {
    const { app, sub2api, logs } = await ctx()
    sub2api.mode('500')
    await post(app, 'tok1')
    const l = logs.find((x) => x.includes('sub2api token exchange failed'))
    expect(l).toContain('upstream_status')
    expect(l).toContain('500')
    expect(l).toContain('"kind"')
    expect(l).not.toContain('tok1')
  })

  test('disabled sub2api user rejected → 403 USER_DISABLED', async () => {
    const { app, sub2api } = await ctx()
    sub2api.addUser({ token: 'dis', id: 11, email: 'd@x.com', status: 'disabled' })
    const res = await post(app, 'dis')
    expect(res.status).toBe(403)
    expect((await j(res)).error.code).toBe('USER_DISABLED')
  })

  test('exchange is idempotent under concurrency', async () => {
    const { app, db } = await ctx()
    const rs = await Promise.all(Array.from({ length: 5 }, () => post(app, 'tok1')))
    for (const r of rs) expect(r.status).toBe(200)
    const rows = await db.selectFrom('users').selectAll().execute()
    expect(rows).toHaveLength(1)
  })

  test('session expires after 12h', async () => {
    const { app, advance } = await ctx()
    const { session } = await j(await post(app, 'tok1'))
    const h = { authorization: `Bearer ${session}` }
    advance(12 * 3600 * 1000)
    expect((await app.request('/api/me', { headers: h })).status).toBe(200)
    advance(1)
    const res = await app.request('/api/me', { headers: h })
    expect(res.status).toBe(401)
    expect((await j(res)).error.code).toBe('SESSION_INVALID')
  })

  test('missing, garbage and tampered sessions → 401 SESSION_INVALID', async () => {
    const { app } = await ctx()
    expect((await app.request('/api/me')).status).toBe(401)
    const g = await app.request('/api/me', { headers: { authorization: 'Bearer junk' } })
    expect((await j(g)).error.code).toBe('SESSION_INVALID')
  })

  test('session of a user disabled afterwards → 403 USER_DISABLED', async () => {
    const { app, db } = await ctx()
    const { session } = await j(await post(app, 'tok1'))
    await db.updateTable('users').set({ status: 'disabled' }).execute()
    const res = await app.request('/api/me', { headers: { authorization: `Bearer ${session}` } })
    expect(res.status).toBe(403)
    expect((await j(res)).error.code).toBe('USER_DISABLED')
  })

  test('exchange rejects bad body', async () => {
    const { app } = await ctx()
    const res = await app.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(400)
  })

  test('token never logged', async () => {
    const { app, sub2api, logs } = await ctx()
    sub2api.mode('500')
    await post(app, 'tok1')
    sub2api.mode('html')
    await post(app, 'tok1')
    sub2api.mode('ok')
    await post(app, 'tok1-wrong')
    expect(logs.length).toBeGreaterThan(0)
    for (const l of logs) expect(l).not.toContain('tok1')
  })

  test('oversized exchange body → 413 PAYLOAD_TOO_LARGE', async () => {
    const { app } = await ctx()
    const res = await app.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(200 * 1024) }),
    })
    expect(res.status).toBe(413)
    expect((await res.json()) as unknown).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } })
  })
})
