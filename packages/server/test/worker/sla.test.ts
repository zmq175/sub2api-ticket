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
const BUDGET = 40

describe('SLA on D1', () => {
  test('business-hours deadlines in workerd; ticket writes stay within the D1 budget', async () => {
    const sub2api = createFakeSub2api()
    const counted = countingD1(env.DB)
    // Friday 2026-12-04 17:30 in Shanghai.
    let now = Date.parse('2026-12-04T17:30:00+08:00')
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
    /** Runs one request and returns its D1 query count. */
    const counting = async (run: () => Response | Promise<Response>, status: number) => {
      const before = counted.count()
      const r = await run()
      expect(r.status).toBe(status)
      return { n: counted.count() - before, body: await j(r) }
    }

    let admin = await login(951, 'admin951@x.com', 'admin')
    let user = await login(952, 'user952@x.com')
    const day = { start: '09:00', end: '18:00' }
    const sla = await counting(
      () =>
        call(admin, 'PUT', '/api/admin/settings/sla', {
          enabled: true,
          targets: {
            urgent: { firstResponseMinutes: 60, resolveMinutes: 480 },
            high: { firstResponseMinutes: 240, resolveMinutes: 1440 },
            normal: { firstResponseMinutes: 480, resolveMinutes: 2880 },
            low: { firstResponseMinutes: 1440, resolveMinutes: 5760 },
          },
          businessHours: { mode: 'custom', week: [day, day, day, day, day, null, null] },
        }),
      200,
    )
    expect(sla.n).toBeLessThanOrEqual(BUDGET)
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

    const created = await counting(
      () =>
        call(user, 'POST', '/api/tickets', {
          subject: 'Help',
          categoryId: cat.id,
          body: 'first',
          priority: 'urgent',
        }),
      201,
    )
    expect(created.n).toBeLessThanOrEqual(BUDGET)
    const number = created.body.number as number
    const detail = await j(await call(admin, 'GET', `/api/agent/tickets/${number}`))
    expect(detail.ticket.sla).toMatchObject({
      firstResponseDueAt: Date.parse('2026-12-07T09:30:00+08:00'),
      // 30 minutes on Friday, then 7.5 hours on Monday.
      resolveDueAt: Date.parse('2026-12-07T16:30:00+08:00'),
      state: 'ok',
    })

    const waiting = await counting(
      () =>
        call(admin, 'POST', `/api/tickets/${number}/messages`, {
          body: 'more info?',
          setStatus: 'waiting_user',
        }),
      201,
    )
    expect(waiting.n).toBeLessThanOrEqual(BUDGET)
    expect(waiting.body.ticket.sla.state).toBe('paused')

    // Paused from Friday 17:30 to Monday 10:00: 30 + 60 business minutes.
    now = Date.parse('2026-12-07T10:00:00+08:00')
    // Sessions last 12 hours.
    admin = await login(951, 'admin951@x.com', 'admin')
    user = await login(952, 'user952@x.com')
    const resumed = await counting(
      () => call(user, 'POST', `/api/tickets/${number}/messages`, { body: 'here' }),
      201,
    )
    expect(resumed.n).toBeLessThanOrEqual(BUDGET)

    now += MIN
    const patched = await counting(
      () => call(admin, 'PATCH', `/api/agent/tickets/${number}`, { priority: 'high' }),
      200,
    )
    expect(patched.n).toBeLessThanOrEqual(BUDGET)
    // high: 1440 + 90 paused from Friday 17:30 = Wednesday 2026-12-09 16:00.
    expect(patched.body.sla.resolveDueAt).toBe(Date.parse('2026-12-09T16:00:00+08:00'))
  })
})
