import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'
import { createApp } from '../../src/app'
import { createD1Db } from '../../src/db/d1'
import { NODE_MAIL_CAPABILITIES } from '../../src/deps'
import { parseEnv } from '../../src/env'
import { createLogger } from '../../src/logging/logger'
import { createMemoryStore } from '../../src/storage/memory'
import { createFakeSub2api } from '../fake-sub2api'
import { countingD1 } from './counting-d1'

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const MIN = 60_000
const DAY = 86_400_000
const BUDGET = 40
const STATS_BUDGET = 10

describe('reports on D1', () => {
  test('stats ≤ 10 queries; rating, audit list and CSV exports within the budget', async () => {
    const sub2api = createFakeSub2api()
    const counted = countingD1(env.DB)
    let now = Date.parse('2026-12-07T10:00:00+08:00')
    const app = createApp({
      db: createD1Db(counted.db),
      dialect: 'd1',
      fetch: sub2api.fetch,
      env: parseEnv({
        SUB2API_BASE_URL: 'https://sub2api.test',
        PUBLIC_URL: 'https://tickets.test',
        APP_SECRET: 'x'.repeat(40),
        DB_DRIVER: 'd1',
      }),
      now: () => now,
      logger: createLogger('error'),
      storage: createMemoryStore(),
      mailCapabilities: NODE_MAIL_CAPABILITIES,
      mail: {},
      clientIpSource: 'cf-connecting-ip',
    })
    const login = async (id: number, email: string, role = 'user') => {
      sub2api.addUser({ token: `tok-${id}`, id, email, role })
      const r = await app.request('/api/auth/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: `tok-${id}` }),
      })
      return (await j(r)).session as string
    }
    const call = (session: string, method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const counting = async (run: () => Response | Promise<Response>, status: number) => {
      const before = counted.count()
      const r = await run()
      expect(r.status).toBe(status)
      await r.arrayBuffer()
      return counted.count() - before
    }

    const admin = await login(961, 'admin961@x.com', 'admin')
    const user = await login(962, 'user962@x.com')
    const agentEmail = 'agent963@x.com'
    expect(
      (await call(admin, 'POST', '/api/admin/team', { email: agentEmail, role: 'agent' })).status,
    ).toBe(201)
    const agent = await login(963, agentEmail)
    expect(
      (
        await call(admin, 'PUT', '/api/admin/settings/general', {
          siteName: 'Desk',
          primaryColor: '#2563eb',
          defaultLocale: 'zh',
          timezone: 'Asia/Shanghai',
          openInSiteUrl: '',
        })
      ).status,
    ).toBe(200)
    const cat = await j(
      await call(admin, 'POST', '/api/admin/categories', { nameZh: '问题', nameEn: 'Issue' }),
    )
    const numbers: number[] = []
    for (let i = 0; i < 4; i++) {
      const r = await call(user, 'POST', '/api/tickets', {
        subject: `Help ${i}`,
        categoryId: cat.id,
        body: 'first',
      })
      expect(r.status).toBe(201)
      numbers.push((await j(r)).number)
      now += MIN
    }
    const [first, second] = numbers as [number, number]
    const me = await j(await call(agent, 'GET', '/api/me'))
    expect(
      (
        await call(agent, 'PATCH', `/api/agent/tickets/${first}`, {
          assigneeId: me.user.id,
        })
      ).status,
    ).toBe(200)
    now += MIN
    expect(
      (
        await call(agent, 'POST', `/api/tickets/${first}/messages`, {
          body: 'done',
          setStatus: 'resolved',
        })
      ).status,
    ).toBe(201)
    now += MIN

    const rating = await counting(
      () => call(user, 'POST', `/api/tickets/${first}/rating`, { rating: 5, comment: 'great' }),
      200,
    )
    expect(rating).toBeLessThanOrEqual(BUDGET)
    await counting(() => call(user, 'POST', `/api/tickets/${second}/rating`, { rating: 5 }), 409)

    // The last ticket goes untouched since 20 days ago, its first response 1 day overdue: the
    // aggregate over running tickets outside the main read must count the miss (D1 SQL).
    const lastNumber = numbers[3] as number
    await env.DB.prepare(
      'update tickets set created_at = ?, last_activity_at = ?, first_response_due_at = ? where number = ?',
    )
      .bind(now - 20 * DAY, now - 20 * DAY, now - DAY, lastNumber)
      .run()

    const stats = await counting(() => call(agent, 'GET', '/api/stats?days=90'), 200)
    expect(stats).toBeLessThanOrEqual(STATS_BUDGET)
    // Pinned: auth (2) + settings + tickets + open-assigned + team + untouched-miss aggregate.
    expect(stats).toBe(7)
    const s = await j(await call(agent, 'GET', '/api/stats?days=7'))
    expect(s.daily.at(-1)).toEqual({ date: '2026-12-07', created: 3, resolved: 1 })
    expect(s.satisfaction).toMatchObject({ avg: 5, count: 1 })
    // First response: one met (ticket 1), one missed (the untouched ticket).
    expect(s.sla).toEqual({ firstResponseMetPct: 50, resolutionMetPct: 100 })
    for (const kind of ['daily', 'agents']) {
      const n = await counting(() => call(admin, 'GET', `/api/stats.csv?days=30&kind=${kind}`), 200)
      expect(n).toBeLessThanOrEqual(STATS_BUDGET)
      // Admin by sub2api role: no team lookup in auth.
      expect(n).toBe(6)
    }

    const audit = await counting(() => call(admin, 'GET', '/api/admin/audit?pageSize=50'), 200)
    expect(audit).toBeLessThanOrEqual(BUDGET)
    const csv = await counting(() => call(admin, 'GET', '/api/admin/audit.csv'), 200)
    expect(csv).toBeLessThanOrEqual(BUDGET)
  })
})
