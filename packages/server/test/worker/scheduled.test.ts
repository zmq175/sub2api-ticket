import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, test, vi } from 'vitest'
import worker, { type WorkerEnv } from '../../src/runtime/worker'

const workerEnv = {
  ...env,
  SUB2API_BASE_URL: 'https://sub2api.test',
  PUBLIC_URL: 'https://tickets.test',
  APP_SECRET: 'x'.repeat(40),
}

const MINUTE_CRON = '* * * * *'
const QUARTER_CRON = '*/15 * * * *'

async function runCron(cron: string, scheduledTime: number, e: WorkerEnv) {
  const ctx = createExecutionContext()
  await worker.scheduled(createScheduledController({ scheduledTime, cron }), e, ctx)
  await waitOnExecutionContext(ctx)
}

/**
 * Counts D1 queries the way the Workers limit does: every executed statement is one, a whole
 * `batch()` is one. Statements are passed to `batch()` unwrapped.
 */
function countingD1(db: D1Database): { db: D1Database; count: () => number } {
  let n = 0
  const originals = new WeakMap<object, D1PreparedStatement>()
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target)
        if (typeof v !== 'function') return v
        if (prop === 'bind') return (...a: unknown[]) => wrap(v.apply(target, a))
        if (prop === 'all' || prop === 'run' || prop === 'first' || prop === 'raw') {
          return (...a: unknown[]) => {
            n++
            return v.apply(target, a)
          }
        }
        return v.bind(target)
      },
    })
    originals.set(proxy, stmt)
    return proxy
  }
  const proxy = new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target)
      if (prop === 'prepare') return (q: string) => wrap(target.prepare(q))
      if (prop === 'batch') {
        return (stmts: D1PreparedStatement[]) => {
          n++
          return target.batch(stmts.map((s) => originals.get(s) ?? s))
        }
      }
      if (prop === 'exec') {
        return (q: string) => {
          n++
          return target.exec(q)
        }
      }
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  return { db: proxy, count: () => n }
}

describe('worker scheduled()', () => {
  test('the 15-minute cron purges a 49h-old orphan; the minute cron does not', async () => {
    const now = Date.now()
    await env.DB.prepare(
      'INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    )
      .bind('u1', 1, 'u@x.com', 'u', 'user', 'active', now, now)
      .run()
    const id = '0190a000-0000-7000-8000-000000000001'
    const key = `att/2026/01/${id}`
    await env.ATTACHMENTS.put(key, new Uint8Array([1, 2, 3]))
    await env.DB.prepare(
      'INSERT INTO attachments (id, uploader_id, storage_key, mime, size, created_at) VALUES (?,?,?,?,?,?)',
    )
      .bind(id, 'u1', key, 'image/png', 3, now - 49 * 3600 * 1000)
      .run()
    await env.DB.prepare(
      'INSERT INTO rate_limits (key, window_start, count) VALUES (?,?,?), (?,?,?)',
    )
      .bind('stale', now - 25 * 3600 * 1000, 1, 'live', now - 1000, 1)
      .run()

    // At :00 both crons fire; each invocation runs only its own jobs.
    await runCron(MINUTE_CRON, 0, workerEnv)
    expect(await env.ATTACHMENTS.get(key)).not.toBeNull()

    await runCron(QUARTER_CRON, 0, workerEnv)
    expect(await env.ATTACHMENTS.get(key)).toBeNull()
    expect(
      await env.DB.prepare('SELECT id FROM attachments WHERE id = ?').bind(id).first(),
    ).toBeNull()
    // rate_limits sweep on D1: ended windows go, live ones stay
    const keys = await env.DB.prepare('SELECT key FROM rate_limits ORDER BY key').all<{
      key: string
    }>()
    expect(keys.results.map((r) => r.key)).toContain('live')
    expect(keys.results.map((r) => r.key)).not.toContain('stale')
  })

  test('an unknown cron is logged with its expression and falls back to minute scheduling', async () => {
    const lines: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((l: unknown) => {
      lines.push(String(l))
    })
    try {
      await runCron('*/5 * * * *', 0, workerEnv)
    } finally {
      spy.mockRestore()
    }
    const warn = lines.map((l) => JSON.parse(l)).find((r) => r.level === 'warn')
    expect(warn).toMatchObject({ data: { cron: '*/5 * * * *' } })
    expect(warn.msg).toMatch(/unknown cron/i)
  })

  test('minute cron coalesces events and delivers them via the EMAIL binding within the D1 budget', async () => {
    const now = Date.now()
    const old = now - 10 * 60_000
    await env.DB.prepare(
      `INSERT INTO settings (key, value_json, updated_at) VALUES (?,?,?)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
    )
      .bind(
        'email',
        JSON.stringify({
          enabled: true,
          provider: 'cloudflare',
          fromName: 'Support',
          fromAddress: 'support@x.com',
          replyTo: '',
          smtp: null,
          resendApiKeySealed: null,
        }),
        now,
      )
      .run()
    const user = 'm-user'
    const agent = 'm-agent'
    const seed = [
      env.DB.prepare(
        'INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, locale, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?), (?,?,?,?,?,?,?,?,?)',
      ).bind(
        user,
        501,
        'mu@x.com',
        'mu',
        'user',
        'active',
        'en',
        old,
        old,
        agent,
        502,
        'ma@x.com',
        'ma',
        'user',
        'active',
        'en',
        old,
        old,
      ),
      env.DB.prepare(
        'INSERT INTO categories (id, name_zh, name_en, created_at, updated_at) VALUES (?,?,?,?,?)',
      ).bind('m-cat', '计费', 'Billing', old, old),
    ]
    // 11 (recipient, ticket) groups: one more than a D1 run takes
    for (let i = 0; i < 11; i++) {
      const ticketId = `m-t-${i}`
      seed.push(
        env.DB.prepare(
          `INSERT INTO tickets (id, number, requester_id, subject, category_id, priority, status,
            created_at, updated_at, last_activity_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        ).bind(
          ticketId,
          900 + i,
          user,
          `Help ${i}`,
          'm-cat',
          'normal',
          'in_progress',
          old,
          old,
          old,
        ),
        env.DB.prepare(
          `INSERT INTO notification_events (id, ticket_id, recipient_id, kind, actor_id, message_id,
            payload_json, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        ).bind(
          `m-e-${i}`,
          ticketId,
          user,
          'agent_replied',
          agent,
          null,
          JSON.stringify({
            messageId: null,
            actorName: 'ma',
            excerpt: `reply ${i}`,
            fromStatus: 'open',
            toStatus: 'in_progress',
          }),
          old + i,
        ),
      )
    }
    await env.DB.batch(seed)

    const sent: { to: string; subject: string; headers: Record<string, string> }[] = []
    const fakeEmail = {
      send: async (m: { to: string; subject: string; headers: Record<string, string> }) => {
        sent.push(m)
        return { messageId: `cf-${sent.length}` }
      },
    } as unknown as SendEmail
    const counted = countingD1(env.DB)
    await runCron(MINUTE_CRON, now, { ...workerEnv, DB: counted.db, EMAIL: fakeEmail })

    // D1 default: 10 groups coalesced and 10 mails sent; the 11th group waits for the next run
    expect(sent).toHaveLength(10)
    expect(sent[0]).toMatchObject({
      to: 'mu@x.com',
      subject: expect.stringContaining('Help 0'),
      headers: { References: '<ticket-m-t-0@tickets.test>' },
    })
    const rows = await env.DB.prepare(
      'SELECT status, provider_message_id FROM email_outbox WHERE recipient_id = ?',
    )
      .bind(user)
      .all<{ status: string; provider_message_id: string }>()
    expect(rows.results).toHaveLength(10)
    expect(rows.results.every((r) => r.status === 'sent' && r.provider_message_id)).toBe(true)
    const left = await env.DB.prepare(
      'SELECT id FROM notification_events WHERE recipient_id = ? AND outbox_id IS NULL',
    )
      .bind(user)
      .all<{ id: string }>()
    expect(left.results.map((r) => r.id)).toEqual(['m-e-10'])
    // Workers Free: at most 50 D1 queries per invocation (a batch counts once)
    expect(counted.count()).toBeLessThanOrEqual(50)
    expect(counted.count()).toBe(EXPECTED_D1_QUERIES)
  })
})

/**
 * coalesce (settings 1 + groups 1 + events 1 + users 1 + tickets 1 + templates 1 + 10 batches
 * + existence check 1 = 17) + deliver (config 1 + release 1 + select 1 + 10 × (claim + result)
 * + health read 1 + health write 1 = 25).
 */
const EXPECTED_D1_QUERIES = 42
