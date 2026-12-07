import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'
import { createApp } from '../../src/app'
import { createD1Db } from '../../src/db/d1'
import { NODE_MAIL_CAPABILITIES } from '../../src/deps'
import { resendFailedOutbox } from '../../src/domain/outbox'
import { parseEnv } from '../../src/env'
import { uuidv7 } from '../../src/ids'
import { createLogger } from '../../src/logging/logger'
import { LINK_TTL_MS, signTicketLink } from '../../src/security/ticket-link'
import { createMemoryStore } from '../../src/storage/memory'
import { makePng } from '../attachment-fixtures'
import { createFakeSub2api } from '../fake-sub2api'
import { countingD1 } from './counting-d1'

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const rawEnv = {
  SUB2API_BASE_URL: 'https://sub2api.test',
  PUBLIC_URL: 'https://tickets.test',
  APP_SECRET: 'x'.repeat(40),
  DB_DRIVER: 'd1',
}

describe('email links on D1', () => {
  test('link sessions cost one settings read; revocation ends codes and sessions', async () => {
    const sub2api = createFakeSub2api()
    const counted = countingD1(env.DB)
    let t = 1_950_000_000_000
    const deps = {
      db: createD1Db(counted.db),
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
    const call = (session: string | null, method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: {
          ...(session ? { authorization: `Bearer ${session}` } : {}),
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.31',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const login = async (id: number, email: string, role = 'user') => {
      sub2api.addUser({ token: `tok-${id}`, id, email, role })
      const b = await j(await call(null, 'POST', '/api/auth/exchange', { token: `tok-${id}` }))
      return { session: b.session as string, id: b.user.id as string }
    }
    const admin = await login(981, 'admin981@x.com', 'admin')
    const user = await login(982, 'user982@x.com')
    const created = await call(user.session, 'POST', '/api/tickets', {
      subject: 'links',
      categoryId: '00000000-0000-7000-8000-000000000001',
      body: 'help',
    })
    expect(created.status).toBe(201)
    const ticket = await j(created)
    const code = (generation: number) =>
      signTicketLink(rawEnv.APP_SECRET, {
        ticketId: ticket.id,
        userId: user.id,
        exp: t + LINK_TTL_MS,
        generation,
      })
    const k0 = await code(0)
    const ex = await call(null, 'POST', '/api/auth/link', { number: ticket.number, k: k0 })
    expect(ex.status).toBe(200)
    expect(ex.headers.get('cache-control')).toBe('no-store')
    const scoped = (await j(ex)).session as string

    // The link-session check on every request: user + one settings read (links switch and
    // generation together, never the `general` row) + role.
    let before = counted.count()
    expect((await call(scoped, 'GET', '/api/me')).status).toBe(200)
    const meQueries = counted.count() - before
    before = counted.count()
    expect((await call(user.session, 'GET', '/api/me')).status).toBe(200)
    const ordinaryQueries = counted.count() - before
    expect(meQueries - ordinaryQueries).toBe(1)
    expect(meQueries).toBe(3)
    before = counted.count()
    expect((await call(scoped, 'GET', `/api/tickets/${ticket.number}`)).status).toBe(200)
    const detail = counted.count() - before
    expect(detail).toBeLessThanOrEqual(40)

    before = counted.count()
    const revoked = await call(admin.session, 'POST', '/api/admin/links/revoke')
    expect(revoked.status).toBe(200)
    const generation = (await j(revoked)).generation as number
    expect(generation).toBeGreaterThanOrEqual(1)
    const revokeQueries = counted.count() - before

    const dead = await call(scoped, 'GET', `/api/tickets/${ticket.number}`)
    expect([dead.status, (await j(dead)).error.code]).toEqual([401, 'SESSION_INVALID'])
    const old = await call(null, 'POST', '/api/auth/link', { number: ticket.number, k: k0 })
    expect([old.status, (await j(old)).error.code]).toEqual([403, 'LINK_INVALID'])
    const fresh = await call(null, 'POST', '/api/auth/link', {
      number: ticket.number,
      k: await code(generation),
    })
    expect(fresh.status).toBe(200)
    expect((await call((await j(fresh)).session, 'GET', '/api/me')).status).toBe(200)
    // measured: auth 1–2 + read, batch, landing check
    expect(revokeQueries).toBeLessThanOrEqual(5)
    // Other files on this database sign generation-0 codes.
    await env.DB.prepare("DELETE FROM settings WHERE key = 'links'").run()
  })

  test('resend-failed counts the rows its update changed (changes() inside a D1 batch)', async () => {
    const db = createD1Db(env.DB)
    const now = 1_960_000_000_000
    const deps = {
      db,
      dialect: 'd1' as const,
      fetch,
      env: parseEnv(rawEnv),
      now: () => now,
      logger: createLogger('error'),
      storage: createMemoryStore(),
      mailCapabilities: NODE_MAIL_CAPABILITIES,
      mail: {},
      clientIpSource: 'cf-connecting-ip' as const,
    }
    const ids: string[] = []
    for (const status of ['failed', 'failed', 'failed', 'sent', 'pending']) {
      const id = uuidv7()
      ids.push(id)
      await db
        .insertInto('emailOutbox')
        .values({
          id,
          kind: 'agent_replied',
          ticketId: null,
          recipientId: null,
          toEmail: 'r@x.com',
          locale: 'en',
          subject: 's',
          textBody: 't',
          htmlBody: '<p>h</p>',
          headersJson: '{}',
          status,
          attempts: status === 'failed' ? 6 : 0,
          nextAttemptAt: status === 'pending' ? now + 3_600_000 : null,
          leaseUntil: null,
          lastError: null,
          providerMessageId: null,
          createdAt: now - 1000,
          sentAt: null,
          updatedAt: now - 1000,
        })
        .execute()
    }
    // Rows other tests left failed on this shared database count too: measure them first.
    const failedBefore = Number(
      (
        await env.DB.prepare(
          "SELECT count(*) AS n FROM email_outbox WHERE status = 'failed'",
        ).first<{
          n: number
        }>()
      )?.n,
    )
    const { count } = await resendFailedOutbox(deps, 'admin-x')
    expect(count).toBe(Math.min(failedBefore, 500))
    expect(count).toBeGreaterThanOrEqual(3)
    const audit = await env.DB.prepare(
      "SELECT data_json FROM audit_logs WHERE action = 'email.outbox.resend_failed' AND created_at = ?",
    )
      .bind(now)
      .all<{ data_json: string }>()
    expect(audit.results.map((r) => JSON.parse(r.data_json))).toEqual([{ count }])
    // nothing failed any more: no audit entry, count 0
    expect(await resendFailedOutbox(deps, 'admin-x')).toEqual({ count: 0 })
    await env.DB.prepare(`DELETE FROM email_outbox WHERE id IN (${ids.map(() => '?').join(',')})`)
      .bind(...ids)
      .run()
  })

  test('attachment URLs on D1: one link-generation read per response, however many images', async () => {
    const sub2api = createFakeSub2api()
    const counted = countingD1(env.DB)
    const deps = {
      db: createD1Db(counted.db),
      dialect: 'd1' as const,
      fetch: sub2api.fetch,
      env: parseEnv(rawEnv),
      now: () => Date.now(),
      logger: createLogger('error'),
      storage: createMemoryStore(),
      mailCapabilities: NODE_MAIL_CAPABILITIES,
      mail: {},
      clientIpSource: 'cf-connecting-ip' as const,
    }
    const app = createApp(deps)
    const call = (session: string, method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${session}`,
          'content-type': 'application/json',
          'cf-connecting-ip': '198.51.100.32',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    sub2api.addUser({ token: 'tok-983', id: 983, email: 'user983@x.com', role: 'user' })
    const ex = await app.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'tok-983' }),
    })
    const session = (await j(ex)).session as string
    const upload = async (pad: number) => {
      const r = await app.request('/api/attachments', {
        method: 'POST',
        headers: { authorization: `Bearer ${session}` },
        body: makePng(pad) as BodyInit,
      })
      expect(r.status).toBe(201)
      return (await j(r)).id as string
    }
    const open = async (attachmentIds: string[]) => {
      const r = await call(session, 'POST', '/api/tickets', {
        subject: 'images',
        categoryId: '00000000-0000-7000-8000-000000000001',
        body: 'b',
        attachmentIds,
      })
      expect(r.status).toBe(201)
      return (await j(r)).number as number
    }
    const plain = await open([])
    const withImages = await open([await upload(1), await upload(2)])
    const reply = await call(session, 'POST', `/api/tickets/${withImages}/messages`, {
      body: 'more',
      attachmentIds: [await upload(3)],
    })
    expect(reply.status).toBe(201)
    const detail = async (n: number) => {
      const before = counted.count()
      const r = await call(session, 'GET', `/api/tickets/${n}`)
      expect(r.status).toBe(200)
      return { n: counted.count() - before, body: await j(r) }
    }
    const a = await detail(plain)
    const b = await detail(withImages)
    const urls = b.body.messages.flatMap((m: { attachments: { url: string }[] }) =>
      m.attachments.map((x) => x.url),
    )
    expect(urls).toHaveLength(3)
    // Task 6: the link generation is read once for the response (the attachments select runs
    // for both tickets), independent of the number of images; without images it is not read.
    expect(b.n - a.n).toBeLessThanOrEqual(1)
    expect(b.n).toBeLessThanOrEqual(40)

    // A file URL is checked (MAC over id, exp and g) before anything is read: junk costs no query.
    const real = new URL(urls[0], 'https://tickets.test')
    const junk = new URL(real)
    junk.searchParams.set('sig', 'A'.repeat(43))
    const otherId = new URL(real)
    otherId.pathname = '/api/files/0190f000-0000-7000-8000-000000000001'
    for (const u of [junk, otherId]) {
      const before = counted.count()
      const r = await app.request(`${u.pathname}${u.search}`)
      expect([r.status, (await j(r)).error.code]).toEqual([403, 'FILE_LINK_INVALID'])
      expect(counted.count() - before).toBe(0)
    }
    // a genuine URL: the generation read and the row read
    const before = counted.count()
    expect((await app.request(`${real.pathname}${real.search}`)).status).toBe(200)
    expect(counted.count() - before).toBeLessThanOrEqual(2)
  })
})
