import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'
import { createApp } from '../../src/app'
import { atomic } from '../../src/db/atomic'
import { createD1Db } from '../../src/db/d1'
import { parseEnv } from '../../src/env'
import { createLogger } from '../../src/logging/logger'
import worker from '../../src/runtime/worker'
import { createFakeSub2api } from '../fake-sub2api'

const rawEnv = {
  SUB2API_BASE_URL: 'https://sub2api.test',
  PUBLIC_URL: 'https://tickets.test',
  APP_SECRET: 'x'.repeat(40),
  DB_DRIVER: 'd1',
}

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe('workers runtime (D1)', () => {
  test('ticket flow on D1', async () => {
    const sub2api = createFakeSub2api()
    const db = createD1Db(env.DB)
    let t = 1_800_000_000_000
    const app = createApp({
      db,
      dialect: 'd1',
      fetch: sub2api.fetch,
      env: parseEnv(rawEnv),
      now: () => t++,
      logger: createLogger('error'),
    })
    const login = async (id: number, email: string, role = 'user') => {
      sub2api.addUser({ token: `tok-${id}`, id, email, role })
      const r = await app.request('/api/auth/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: `tok-${id}` }),
      })
      expect(r.status).toBe(200)
      return (await j(r)).session as string
    }
    const call = (session: string, method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })

    const admin = await login(1, 'admin@x.com', 'admin')
    const user = await login(2, 'user@x.com')

    const cat = await call(admin, 'POST', '/api/admin/categories', {
      nameZh: '问题',
      nameEn: 'Issue',
    })
    expect(cat.status).toBe(201)
    const categoryId = (await j(cat)).id

    const created = await call(user, 'POST', '/api/tickets', {
      subject: 'Help',
      categoryId,
      body: 'first',
    })
    expect(created.status).toBe(201)
    const ticket = await j(created)
    expect(ticket.number).toBe(1)

    const reply = await call(admin, 'POST', `/api/tickets/${ticket.number}/messages`, {
      body: 'on it',
      setStatus: 'in_progress',
    })
    expect(reply.status).toBe(201)

    const detail = await j(await call(user, 'GET', `/api/tickets/${ticket.number}`))
    expect(detail.ticket.status).toBe('in_progress')
    expect(detail.messages).toHaveLength(3)
    expect(detail.messages[0].body).toBe('first')
    expect(detail.messages[1].body).toBe('on it')
  })

  test('atomic on d1 is all-or-nothing', async () => {
    const db = createD1Db(env.DB)
    const ok = db.insertInto('counters').values({ name: 'x', value: 1 }).compile()
    const dup = db.insertInto('counters').values({ name: 'x', value: 2 }).compile()
    await expect(atomic(db, 'd1', [ok, dup])).rejects.toThrow()
    expect(await db.selectFrom('counters').where('name', '=', 'x').selectAll().execute()).toEqual(
      [],
    )

    const a = db.insertInto('counters').values({ name: 'a', value: 1 }).compile()
    const b = db.insertInto('counters').values({ name: 'b', value: 2 }).compile()
    await atomic(db, 'd1', [a, b])
    expect(
      await db.selectFrom('counters').where('name', 'in', ['a', 'b']).selectAll().execute(),
    ).toHaveLength(2)
  })

  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
  const workerEnv = { ...rawEnv, DB: env.DB, ASSETS: env.ASSETS } as unknown as Parameters<
    typeof worker.fetch
  >[1]

  test('worker entry serves healthz and api 404 through the app', async () => {
    const r = await worker.fetch(new Request('https://tickets.test/healthz'), workerEnv, ctx)
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({ ok: true, db: true })
    const r2 = await worker.fetch(new Request('https://tickets.test/api/nope'), workerEnv, ctx)
    expect(r2.status).toBe(404)
  })

  test.each(['/', '/agent/t/1'])('SPA html at %s carries security headers', async (p) => {
    const r = await worker.fetch(new Request(`https://tickets.test${p}`), workerEnv, ctx)
    expect(r.status).toBe(200)
    expect(await r.text()).toContain('<title>spa</title>')
    expect(r.headers.get('content-security-policy')).toContain(
      'frame-ancestors https://sub2api.test',
    )
    expect(r.headers.get('referrer-policy')).toBe('no-referrer')
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
  })
})
