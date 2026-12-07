import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'
import { createApp } from '../../src/app'
import { atomic } from '../../src/db/atomic'
import { createD1Db } from '../../src/db/d1'
import { NODE_MAIL_CAPABILITIES } from '../../src/deps'
import { consumeQuota, refundQuota } from '../../src/domain/rate-limit'
import { toTicketDtos } from '../../src/domain/tickets'
import { parseEnv } from '../../src/env'
import { createLogger } from '../../src/logging/logger'
import worker from '../../src/runtime/worker'
import { LINK_TTL_MS, signTicketLink, signUnsubscribe } from '../../src/security/ticket-link'
import { createMemoryStore } from '../../src/storage/memory'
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

  test('notification events land in the same D1 batch as the ticket write', async () => {
    const sub2api = createFakeSub2api()
    const db = createD1Db(env.DB)
    let t = 1_850_000_000_000
    const app = createApp({
      db,
      dialect: 'd1',
      fetch: sub2api.fetch,
      env: parseEnv(rawEnv),
      now: () => t++,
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
      const b = await j(r)
      return { session: b.session as string, id: b.user.id as string }
    }
    const call = (session: string, method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const admin = await login(31, 'admin31@x.com', 'admin')
    const user = await login(32, 'user32@x.com')
    const admin2 = await login(33, 'admin33@x.com', 'admin')
    await db
      .insertInto('settings')
      .values({
        key: 'email',
        valueJson: JSON.stringify({ enabled: true, provider: 'resend', fromAddress: 'a@x.com' }),
        updatedAt: t,
      })
      .onConflict((oc) => oc.column('key').doNothing())
      .execute()

    const created = await call(user.session, 'POST', '/api/tickets', {
      subject: 'Mail me',
      categoryId: '00000000-0000-7000-8000-000000000001',
      body: '**first**',
    })
    expect(created.status).toBe(201)
    const ticket = await j(created)
    const reply = await call(admin.session, 'POST', `/api/tickets/${ticket.number}/messages`, {
      body: 'done',
      setStatus: 'resolved',
    })
    expect(reply.status).toBe(201)
    const patched = await call(admin.session, 'PATCH', `/api/agent/tickets/${ticket.number}`, {
      status: 'in_progress',
      assigneeId: admin2.id,
    })
    expect(patched.status).toBe(200)

    const events = await db
      .selectFrom('notificationEvents')
      .selectAll()
      .where('ticketId', '=', ticket.id)
      .execute()
    // Storage is shared within this file: staff created by earlier tests are recipients too.
    const ours = new Set([admin.id, admin2.id, user.id])
    const mine = events.filter((e) => ours.has(e.recipientId))
    expect(mine.map((e) => `${e.kind}→${e.recipientId}`).sort()).toEqual(
      [
        `ticket_created→${admin.id}`,
        `ticket_created→${admin2.id}`,
        `ticket_resolved→${user.id}`,
        `ticket_assigned→${admin2.id}`,
      ].sort(),
    )
    const first = events.find((e) => e.kind === 'ticket_created')
    expect(JSON.parse(first?.payloadJson ?? '{}')).toMatchObject({ excerpt: 'first' })
  })

  test('a full queue page with 110 distinct users stays under the D1 parameter limit', async () => {
    const sub2api = createFakeSub2api()
    const db = createD1Db(env.DB)
    const now = 1_800_000_000_000
    const app = createApp({
      db,
      dialect: 'd1',
      fetch: sub2api.fetch,
      env: parseEnv(rawEnv),
      now: () => now,
      logger: createLogger('error'),
      storage: createMemoryStore(),
      mailCapabilities: NODE_MAIL_CAPABILITIES,
      mail: {},
      clientIpSource: 'cf-connecting-ip',
    })
    sub2api.addUser({ token: 'tok-adm', id: 900, email: 'adm@x.com', role: 'admin' })
    const ex = await app.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'tok-adm' }),
    })
    const session = (await j(ex)).session as string
    const catId = 'cat-d1-params'
    await db
      .insertInto('categories')
      .values({ id: catId, nameZh: '甲', nameEn: 'A', active: 1, createdAt: now, updatedAt: now })
      .execute()
    const user = (i: number) => ({
      id: `u-${i}`,
      sub2apiUserId: 10_000 + i,
      email: `u${i}@x.com`,
      username: `u${i}`,
      sub2apiRole: 'user',
      status: 'active',
      createdAt: now,
      updatedAt: now,
    })
    for (let i = 0; i < 110; i += 10) {
      await db
        .insertInto('users')
        .values(Array.from({ length: 10 }, (_, k) => user(i + k)))
        .execute()
    }
    for (let i = 0; i < 55; i++) {
      await db
        .insertInto('tickets')
        .values({
          id: `t-${i}`,
          number: 5000 + i,
          requesterId: `u-${i}`,
          assigneeId: `u-${55 + i}`,
          subject: 's',
          categoryId: catId,
          priority: 'normal',
          status: 'in_progress',
          contextJson: null,
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
        })
        .execute()
    }
    const r = await app.request(
      '/api/agent/tickets?view=all&pageSize=50&categoryId=cat-d1-params',
      {
        headers: { authorization: `Bearer ${session}` },
      },
    )
    expect(r.status).toBe(200)
    const body = await j(r)
    expect(body.items).toHaveLength(50)
    expect(new Set(body.items.map((t: { assignee: { id: string } }) => t.assignee.id)).size).toBe(
      50,
    )
    expect(body.items.every((t: { requester: { email: string } }) => t.requester.email)).toBe(true)
    // DTO building itself chunks its user lookup (55 tickets -> 110 distinct users).
    const rows = await db
      .selectFrom('tickets')
      .selectAll()
      .where('categoryId', '=', catId)
      .execute()
    const dtos = await toTicketDtos(db, rows)
    expect(dtos).toHaveLength(55)
    expect(dtos.every((t) => t.requester.email !== '' && t.assignee !== null)).toBe(true)
  })

  test('D1 migrations seed the default category', async () => {
    const db = createD1Db(env.DB)
    const row = await db
      .selectFrom('categories')
      .selectAll()
      .where('id', '=', '00000000-0000-7000-8000-000000000001')
      .executeTakeFirst()
    expect(row).toMatchObject({ nameZh: '一般问题', nameEn: 'General', sort: 0, active: 1 })
    expect(row?.createdAt).toBeGreaterThan(1_600_000_000_000)
  })

  test('upload quota on d1 is check-before-add and refundable', async () => {
    const db = createD1Db(env.DB)
    const now = 1_800_000_000_000
    expect(await consumeQuota(db, 'q-d1', 10, 1000, now, 6)).toEqual({ windowStart: now })
    expect(await consumeQuota(db, 'q-d1', 10, 1000, now, 5)).toBeNull()
    await refundQuota(db, 'q-d1', now, 2)
    expect(await consumeQuota(db, 'q-d1', 10, 1000, now, 6)).toEqual({ windowStart: now })
    const row = await db
      .selectFrom('rateLimits')
      .select('count')
      .where('key', '=', 'q-d1')
      .executeTakeFirst()
    expect(row?.count).toBe(10)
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
    const miss = db.updateTable('counters').set({ value: 9 }).where('name', '=', 'none').compile()
    // the rows each statement changed (backup write-backs check that their guard held)
    expect(await atomic(db, 'd1', [a, b, miss])).toEqual([1, 1, 0])
    expect(
      await db.selectFrom('counters').where('name', 'in', ['a', 'b']).selectAll().execute(),
    ).toHaveLength(2)
  })

  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
  const workerEnv = {
    ...rawEnv,
    DB: env.DB,
    ASSETS: env.ASSETS,
    ATTACHMENTS: env.ATTACHMENTS,
  } as unknown as Parameters<typeof worker.fetch>[1]

  test('worker smoke healthz test sets its own email config', async () => {
    // Switched on with Resend but no API key: that config cannot be used, so `email` is
    // `failing`. It is informational only and never affects `ok`. Set here, so the result does
    // not depend on what an earlier test left behind.
    const putEmail = (value: unknown) =>
      env.DB.prepare(
        `INSERT INTO settings (key, value_json, updated_at) VALUES ('email', ?, 1)
         ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
      )
        .bind(JSON.stringify(value))
        .run()
    const broken = {
      enabled: true,
      provider: 'resend',
      fromName: 'Support',
      fromAddress: 'support@x.com',
      replyTo: '',
      smtp: null,
      resendApiKeySealed: null,
    }
    await putEmail(broken)
    const r = await worker.fetch(new Request('https://tickets.test/healthz'), workerEnv, ctx)
    expect(r.status).toBe(200)
    const body = await j(r)
    expect(body).toMatchObject({ ok: true, db: true, storage: true })
    expect(body.email).toBe('failing')
    await putEmail({ ...broken, enabled: false })
    const off = await worker.fetch(new Request('https://tickets.test/healthz'), workerEnv, ctx)
    expect(await j(off)).toEqual({ ok: true, db: true, storage: true, email: 'disabled' })
    const r2 = await worker.fetch(new Request('https://tickets.test/api/nope'), workerEnv, ctx)
    expect(r2.status).toBe(404)
  })

  test('missing R2 binding: api and healthz are 503 STORAGE_UNAVAILABLE, SPA still served', async () => {
    const errors: unknown[][] = []
    const orig = console.error
    console.error = (...a: unknown[]) => {
      errors.push(a)
    }
    try {
      const noR2 = { ...workerEnv, ATTACHMENTS: undefined } as unknown as typeof workerEnv
      for (const p of ['/healthz', '/api/attachments/config']) {
        const r = await worker.fetch(new Request(`https://tickets.test${p}`), noR2, ctx)
        expect(r.status).toBe(503)
        const body = await j(r)
        expect(body.error.code).toBe('STORAGE_UNAVAILABLE')
      }
      expect(JSON.stringify(errors)).toContain('R2 binding ATTACHMENTS is not configured')
      const spa = await worker.fetch(new Request('https://tickets.test/'), noR2, ctx)
      expect(spa.status).toBe(200)
      errors.length = 0
      await worker.scheduled(
        { scheduledTime: Date.now(), cron: '*/15 * * * *', noRetry() {} } as ScheduledController,
        noR2,
        ctx,
      )
      expect(JSON.stringify(errors)).toContain('R2 binding ATTACHMENTS is not configured')
    } finally {
      console.error = orig
    }
  })

  test('one-click POST /unsubscribe reaches the app; GET /unsubscribe is the SPA', async () => {
    const userId = '0190b000-0000-7000-8000-00000000d1d1'
    await createD1Db(env.DB)
      .insertInto('users')
      .values({
        id: userId,
        sub2apiUserId: 990_001,
        email: 'unsub@x.com',
        username: 'unsub',
        sub2apiRole: 'user',
        status: 'active',
        locale: null,
        createdAt: 1,
        updatedAt: 1,
      })
      .execute()
    const t = await signUnsubscribe(rawEnv.APP_SECRET, userId, 'replies')
    const url = `https://tickets.test/unsubscribe?t=${t}`

    const spa = await worker.fetch(new Request(url), workerEnv, ctx)
    expect(spa.status).toBe(200)
    expect(await spa.text()).toContain('<title>spa</title>')
    const before = await env.DB.prepare(
      'select count(*) as n from notification_prefs where user_id = ?',
    )
      .bind(userId)
      .first<{ n: number }>()
    expect(before?.n).toBe(0)

    for (let i = 0; i < 2; i++) {
      const r = await worker.fetch(
        new Request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'List-Unsubscribe=One-Click',
        }),
        workerEnv,
        ctx,
      )
      expect(r.status).toBe(200)
      expect(r.headers.get('content-type')).toContain('text/plain')
    }
    const row = await env.DB.prepare('select prefs_json from notification_prefs where user_id = ?')
      .bind(userId)
      .first<{ prefs_json: string }>()
    expect(JSON.parse(row?.prefs_json ?? '{}')).toMatchObject({ replies: false })

    const bad = await worker.fetch(
      new Request('https://tickets.test/unsubscribe?t=nope', { method: 'POST' }),
      workerEnv,
      ctx,
    )
    expect(bad.status).toBe(403)
  })

  test('Workers key the unsubscribe rate limit on cf-connecting-ip', async () => {
    const send = (cf: string, xff: string) =>
      worker.fetch(
        new Request('https://tickets.test/unsubscribe?t=bad', {
          method: 'POST',
          headers: { 'cf-connecting-ip': cf, 'x-forwarded-for': xff },
        }),
        workerEnv,
        ctx,
      )
    for (let i = 0; i < 30; i++) expect((await send('192.0.2.77', `3.0.0.${i}`)).status).toBe(403)
    expect((await send('192.0.2.77', '3.0.0.99')).status).toBe(429)
    expect((await send('192.0.2.78', '3.0.0.99')).status).toBe(403)
  })

  test.each(['/', '/agent/t/1', '/assets/missing.png'])(
    'SPA html at %s carries security headers',
    async (p) => {
      const r = await worker.fetch(new Request(`https://tickets.test${p}`), workerEnv, ctx)
      expect(r.status).toBe(200)
      expect(await r.text()).toContain('<title>spa</title>')
      expect(r.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://sub2api.test',
      )
      expect(r.headers.get('referrer-policy')).toBe('no-referrer')
      expect(r.headers.get('x-content-type-options')).toBe('nosniff')
    },
  )

  test('deep link: scoped session on D1 reaches its ticket only', async () => {
    const sub2api = createFakeSub2api()
    const db = createD1Db(env.DB)
    let t = 1_900_000_000_000
    const deps = {
      db,
      dialect: 'd1' as const,
      fetch: sub2api.fetch,
      env: parseEnv(rawEnv),
      now: () => t++,
      logger: createLogger('error'),
      storage: createMemoryStore(),
      mailCapabilities: NODE_MAIL_CAPABILITIES,
      mail: {},
      clientIpSource: 'cf-connecting-ip' as const,
    }
    const app = createApp(deps)
    const login = async (id: number, email: string, role = 'user') => {
      sub2api.addUser({ token: `tok-${id}`, id, email, role })
      const r = await app.request('/api/auth/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: `tok-${id}` }),
      })
      const b = await j(r)
      return { session: b.session as string, id: b.user.id as string }
    }
    const call = (session: string | null, method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: {
          ...(session ? { authorization: `Bearer ${session}` } : {}),
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.9',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const admin = await login(51, 'admin51@x.com', 'admin')
    const user = await login(52, 'user52@x.com')
    const newTicket = async (subject: string) => {
      const r = await call(user.session, 'POST', '/api/tickets', {
        subject,
        categoryId: '00000000-0000-7000-8000-000000000001',
        body: 'help',
      })
      expect(r.status).toBe(201)
      return await j(r)
    }
    const a = await newTicket('A')
    const b = await newTicket('B')
    const k = await signTicketLink(rawEnv.APP_SECRET, {
      ticketId: a.id,
      userId: user.id,
      exp: t + LINK_TTL_MS,
      generation: 0,
    })
    const ex = await call(null, 'POST', '/api/auth/link', { number: a.number, k })
    expect(ex.status).toBe(200)
    const linked = await j(ex)
    expect(linked.scope).toEqual({ ticketNumber: a.number })
    const s = linked.session as string

    expect((await j(await call(s, 'GET', '/api/me'))).scope).toEqual({ ticketNumber: a.number })
    expect((await call(s, 'GET', `/api/tickets/${a.number}`)).status).toBe(200)
    expect((await call(s, 'GET', '/api/categories')).status).toBe(200)
    expect(
      (await call(s, 'POST', `/api/tickets/${a.number}/messages`, { body: 'via link' })).status,
    ).toBe(201)
    for (const [method, path] of [
      ['GET', `/api/tickets/${b.number}`],
      ['GET', '/api/tickets'],
      ['GET', '/api/me/notifications'],
      ['GET', '/api/agent/tickets'],
    ] as const) {
      const r = await call(s, method, path)
      expect([path, r.status, (await j(r)).error.code]).toEqual([path, 403, 'SCOPE_RESTRICTED'])
    }
    // anonymous site info
    expect(await j(await call(null, 'GET', '/api/public/site'))).toEqual({
      siteName: '工单中心',
      openInSiteUrl: 'https://sub2api.test',
      logoUrl: null,
      primaryColor: '#2563eb',
      defaultLocale: 'zh',
      turnstileSiteKey: null,
    })
    // the switch kills issued sessions and the exchange
    const off = await call(admin.session, 'PUT', '/api/admin/email/notifications', {
      linksEnabled: false,
      coalesceSeconds: 120,
      siteName: '工单中心',
      openInSiteUrl: 'https://sub2api.test',
      defaultLocale: 'zh',
    })
    expect(off.status).toBe(200)
    const dead = await call(s, 'GET', `/api/tickets/${a.number}`)
    expect([dead.status, (await j(dead)).error.code]).toEqual([403, 'LINKS_DISABLED'])
    const exOff = await call(null, 'POST', '/api/auth/link', { number: a.number, k })
    expect([exOff.status, (await j(exOff)).error.code]).toEqual([403, 'LINKS_DISABLED'])
    await db.deleteFrom('settings').where('key', '=', 'email.notifications').execute()
  })
})
