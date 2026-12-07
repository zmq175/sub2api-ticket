import { afterAll, afterEach, describe, expect, test, vi } from 'vitest'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)
afterEach(() => {
  vi.useRealTimers()
})

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()
const API_KEY = 'admin-key-SECRET-5f1e9a'
const REQUESTER_SUB2API_ID = 20

/** Only timers are faked; real I/O (session crypto) runs first, so wait for the outgoing call. */
const fakeTimeouts = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 10_000 && !cond(); i++) await new Promise((r) => setImmediate(r))
  expect(cond()).toBe(true)
}

describe.each(dialectsUnderTest())('sub2api user context (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const agentA = await loginAs(c, { id: 2, email: 'a@x.com', role: 'agent' })
    const agentB = await loginAs(c, { id: 3, email: 'b@x.com', role: 'agent' })
    const user = await loginAs(c, { id: REQUESTER_SUB2API_ID, email: 'u@x.com' })
    const categoryId = await seedCategory(c)
    const call = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const created = await call(user, 'POST', '/api/tickets', {
      subject: 'Balance question',
      categoryId,
      body: 'where did my credit go',
    })
    expect(created.status).toBe(201)
    const ticket = (await j(created)) as { number: number }
    const putSettings = async (body: unknown) => {
      const r = await call(admin, 'PUT', '/api/admin/settings/user-context', body)
      expect(r.status).toBe(200)
      return await r.text()
    }
    const lookup = (s: { session: string } = agentA, n = ticket.number) =>
      call(s, 'GET', `/api/agent/tickets/${n}/requester-context`)
    const adminCalls = () =>
      c.sub2api.calls.filter((r) => new URL(r.url).pathname.startsWith('/api/v1/admin/'))
    const seedSub2api = () => {
      c.sub2api.setAdminKey(API_KEY)
      c.sub2api.addAdminUser({
        id: REQUESTER_SUB2API_ID,
        balance: 12.345,
        allowedGroups: [3, 7],
        lastUsedAt: '2026-12-06T09:30:45+08:00',
      })
      c.sub2api.addGroup({ id: 3, name: 'Claude Max' })
      c.sub2api.addGroup({ id: 5, name: 'Other' })
      c.sub2api.setUsage(REQUESTER_SUB2API_ID, {
        total_requests: 1234,
        total_tokens: 5_678_901,
        total_actual_cost: 7.5,
      })
    }
    return {
      ...c,
      admin,
      agentA,
      agentB,
      user,
      ticket,
      call,
      putSettings,
      lookup,
      adminCalls,
      seedSub2api,
    }
  }

  test('settings: key is write-only (apiKeySet), kept on omit or empty, cleared on null', async () => {
    const { call, admin, agentA, putSettings } = await setup()
    const initial = await call(admin, 'GET', '/api/admin/settings/user-context')
    expect(await j(initial)).toEqual({ enabled: false, apiKeySet: false })
    expect(JSON.parse(await putSettings({ enabled: true, apiKey: API_KEY }))).toEqual({
      enabled: true,
      apiKeySet: true,
    })
    expect(JSON.parse(await putSettings({ enabled: true }))).toEqual({
      enabled: true,
      apiKeySet: true,
    })
    expect(JSON.parse(await putSettings({ enabled: false, apiKey: '' }))).toEqual({
      enabled: false,
      apiKeySet: true,
    })
    expect(JSON.parse(await putSettings({ enabled: false, apiKey: null }))).toEqual({
      enabled: false,
      apiKeySet: false,
    })
    expect((await call(agentA, 'GET', '/api/admin/settings/user-context')).status).toBe(403)
    const bad = await call(admin, 'PUT', '/api/admin/settings/user-context', {
      enabled: true,
      extra: 1,
    })
    expect(bad.status).toBe(400)
  })

  test('disabled → 409 USER_CONTEXT_DISABLED', async () => {
    const { lookup, putSettings, adminCalls, seedSub2api } = await setup()
    seedSub2api()
    const off = await lookup()
    expect(off.status).toBe(409)
    expect((await j(off)).error.code).toBe('USER_CONTEXT_DISABLED')
    // Stored key but switched off.
    await putSettings({ enabled: false, apiKey: API_KEY })
    expect((await j(await lookup())).error.code).toBe('USER_CONTEXT_DISABLED')
    // Switched on without a key: nothing to call sub2api with.
    await putSettings({ enabled: true, apiKey: null })
    const noKey = await lookup()
    expect(noKey.status).toBe(409)
    expect((await j(noKey)).error.code).toBe('USER_CONTEXT_DISABLED')
    expect(adminCalls()).toHaveLength(0)
  })

  test('enabled shows verified fields with labels', async () => {
    const c = await setup()
    c.seedSub2api()
    await c.putSettings({ enabled: true, apiKey: API_KEY })
    const r = await c.lookup()
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({
      fields: [
        { key: 'balance', label: '余额', value: '$12.35' },
        { key: 'allowedGroups', label: '授权分组', value: 'Claude Max, #7' },
        { key: 'lastUsedAt', label: '最近使用', value: '2026-12-06 01:30 UTC' },
        { key: 'requests7d', label: '近 7 天请求数', value: '1234' },
        { key: 'tokens7d', label: '近 7 天 Token 数', value: '5678901' },
        { key: 'cost7d', label: '近 7 天消费', value: '$7.50' },
      ],
      fetchedAt: c.deps.now(),
    })
    const calls = c.adminCalls()
    const paths = calls.map((q) => {
      const u = new URL(q.url)
      return `${u.pathname}${u.search}`
    })
    expect(paths.sort()).toEqual([
      '/api/v1/admin/groups/all',
      `/api/v1/admin/usage/stats?user_id=${REQUESTER_SUB2API_ID}&period=week`,
      `/api/v1/admin/users/${REQUESTER_SUB2API_ID}`,
    ])
    for (const q of calls) {
      expect(q.method).toBe('GET')
      expect(q.headers.get('x-api-key')).toBe(API_KEY)
      expect(q.headers.get('authorization')).toBeNull()
      expect(q.redirect).toBe('manual')
      expect(new URL(q.url).origin).toBe('https://sub2api.test')
    }

    // English labels for an agent who chose English; no groups → no group lookup.
    await c.db
      .updateTable('users')
      .set({ locale: 'en' })
      .where('id', '=', c.agentA.userId)
      .execute()
    c.sub2api.addAdminUser({ id: REQUESTER_SUB2API_ID, balance: 0, allowedGroups: null })
    const before = c.adminCalls().length
    const en = await j(await c.lookup())
    expect(en.fields).toEqual([
      { key: 'balance', label: 'Balance', value: '$0.00' },
      { key: 'allowedGroups', label: 'Allowed groups', value: '—' },
      { key: 'requests7d', label: 'Requests (7 days)', value: '1234' },
      { key: 'tokens7d', label: 'Tokens (7 days)', value: '5678901' },
      { key: 'cost7d', label: 'Spend (7 days)', value: '$7.50' },
    ])
    expect(c.adminCalls().length - before).toBe(2)
  })

  test('api key never appears in responses or logs', async () => {
    const c = await setup()
    c.seedSub2api()
    const seen: string[] = []
    seen.push(await c.putSettings({ enabled: true, apiKey: API_KEY }))
    seen.push(await (await c.call(c.admin, 'GET', '/api/admin/settings/user-context')).text())
    const ok = await c.lookup()
    expect(ok.status).toBe(200)
    seen.push(await ok.text())
    // sub2api rejects the key and later fails outright: the errors must not carry it either.
    c.sub2api.setAdminKey('another-key')
    const rejected = await c.lookup()
    expect(rejected.status).toBe(502)
    seen.push(await rejected.text())
    c.sub2api.mode('500')
    const failed = await c.lookup()
    expect(failed.status).toBe(502)
    seen.push(await failed.text())
    for (const body of seen) expect(body).not.toContain(API_KEY)
    expect(c.logs.length).toBeGreaterThan(0)
    for (const line of c.logs) expect(line).not.toContain(API_KEY)
    // Stored sealed, not in the clear.
    const row = await c.db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'user_context')
      .executeTakeFirstOrThrow()
    expect(row.valueJson).not.toContain(API_KEY)
    // The audit entry records only which settings changed.
    const audit = await c.db.selectFrom('auditLogs').select('dataJson').execute()
    for (const a of audit) expect(a.dataJson ?? '').not.toContain(API_KEY)
  })

  test('sub2api 5xx or timeout → 502 SUB2API_UNAVAILABLE', async () => {
    const c = await setup()
    c.seedSub2api()
    await c.putSettings({ enabled: true, apiKey: API_KEY })
    for (const m of ['500', 'html', 'redirect'] as const) {
      c.sub2api.mode(m)
      const r = await c.lookup()
      expect(r.status).toBe(502)
      expect((await j(r)).error.code).toBe('SUB2API_UNAVAILABLE')
    }
    c.sub2api.mode('ok')
    expect((await c.lookup()).status).toBe(200)
    // A requester sub2api no longer knows (404 there): same answer.
    const stranger = await loginAs(c, { id: 21, email: 'gone@x.com' })
    const cat = await seedCategory(c)
    const t2 = await c.call(stranger, 'POST', '/api/tickets', {
      subject: 'Gone',
      categoryId: cat,
      body: 'deleted upstream',
    })
    expect(t2.status).toBe(201)
    const gone = await c.lookup(c.agentA, (await j(t2)).number)
    expect(gone.status).toBe(502)
    expect((await j(gone)).error.code).toBe('SUB2API_UNAVAILABLE')

    fakeTimeouts()
    c.sub2api.mode('timeout')
    const sent = c.sub2api.calls.length
    const p = c.lookup()
    await until(() => c.sub2api.calls.length === sent + 2)
    await vi.advanceTimersByTimeAsync(5000)
    const timedOut = await p
    expect(timedOut.status).toBe(502)
    expect((await j(timedOut)).error.code).toBe('SUB2API_UNAVAILABLE')
    expect(c.logs.some((l) => l.includes('timeout'))).toBe(true)
  })

  test('respects visibility', async () => {
    const c = await setup()
    c.seedSub2api()
    await c.putSettings({ enabled: true, apiKey: API_KEY })
    const assign = await c.call(c.admin, 'PATCH', `/api/agent/tickets/${c.ticket.number}`, {
      assigneeId: c.agentB.userId,
    })
    expect(assign.status).toBe(200)
    const scope = await c.call(c.admin, 'PUT', '/api/admin/settings/workspace', {
      agentVisibility: 'assigned_and_unassigned',
    })
    expect(scope.status).toBe(200)

    const hidden = await c.lookup(c.agentA)
    expect(hidden.status).toBe(404)
    expect((await j(hidden)).error.code).toBe('TICKET_NOT_FOUND')
    const missing = await c.lookup(c.agentA, 999_999)
    expect(missing.status).toBe(404)
    expect(c.adminCalls()).toHaveLength(0)

    expect((await c.lookup(c.agentB)).status).toBe(200)
    expect((await c.lookup(c.admin)).status).toBe(200)
    // The requester is not staff.
    expect((await c.lookup(c.user)).status).toBe(403)
  })

  test('check-sub2api reports reachable with status and latency; unreachable gives ok:false', async () => {
    const c = await setup()
    const check = () => c.call(c.admin, 'POST', '/api/admin/settings/general/check-sub2api')
    const r = await check()
    expect(r.status).toBe(200)
    const body = await j(r)
    expect(body).toEqual({ ok: true, status: 200, latencyMs: expect.any(Number) })
    expect(body.latencyMs).toBeGreaterThanOrEqual(0)
    const probe = c.sub2api.calls.at(-1) as Request
    expect(probe.url).toBe('https://sub2api.test/')
    expect(probe.method).toBe('GET')
    expect(probe.redirect).toBe('manual')
    expect(probe.headers.get('x-api-key')).toBeNull()
    expect(probe.headers.get('authorization')).toBeNull()

    // Any HTTP answer means reachable; a redirect is reported, not followed.
    for (const [m, status] of [
      ['500', 500],
      ['redirect', 302],
    ] as const) {
      c.sub2api.mode(m)
      const before = c.sub2api.calls.length
      expect(await j(await check())).toEqual({ ok: true, status, latencyMs: expect.any(Number) })
      expect(c.sub2api.calls.length - before).toBe(1)
    }

    const realFetch = c.deps.fetch
    ;(c.deps as { fetch: typeof fetch }).fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    expect(await j(await check())).toEqual({
      ok: false,
      status: null,
      latencyMs: expect.any(Number),
      error: 'unreachable',
    })
    ;(c.deps as { fetch: typeof fetch }).fetch = realFetch

    fakeTimeouts()
    c.sub2api.mode('timeout')
    const sent = c.sub2api.calls.length
    const p = Promise.resolve(check())
    await until(() => c.sub2api.calls.length === sent + 1)
    await vi.advanceTimersByTimeAsync(4999)
    let settled = false
    void p.then(() => {
      settled = true
    })
    await new Promise((r) => setImmediate(r))
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await j(await p)).toEqual({
      ok: false,
      status: null,
      latencyMs: expect.any(Number),
      error: 'timeout',
    })
    vi.useRealTimers()

    expect(
      (await c.call(c.agentA, 'POST', '/api/admin/settings/general/check-sub2api')).status,
    ).toBe(403)
  })
})
