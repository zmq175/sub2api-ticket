import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, test, vi } from 'vitest'
import { createBackupJob, EXPECTED_BACKUP_D1_QUERIES } from '../../src/backup/job'
import { createD1Db } from '../../src/db/d1'
import type { AppDeps } from '../../src/deps'
import { EXPECTED_RETENTION_D1_QUERIES, RETENTION_BATCH_D1 } from '../../src/domain/retention'
import worker, { type WorkerEnv } from '../../src/runtime/worker'
import { countingD1 } from './counting-d1'
import { AUTOMATION_JOBS, runCronMeasured, sumOf } from './cron'

const workerEnv = {
  ...env,
  SUB2API_BASE_URL: 'https://sub2api.test',
  PUBLIC_URL: 'https://tickets.test',
  APP_SECRET: 'x'.repeat(40),
}

const MINUTE_CRON = '* * * * *'
const QUARTER_CRON = '*/15 * * * *'
const AUTOMATION_CRON = '*/5 * * * *'

async function runCron(cron: string, scheduledTime: number, e: WorkerEnv) {
  const ctx = createExecutionContext()
  await worker.scheduled(createScheduledController({ scheduledTime, cron }), e, ctx)
  await waitOnExecutionContext(ctx)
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
      await runCron('*/7 * * * *', 0, workerEnv)
    } finally {
      spy.mockRestore()
    }
    const warn = lines.map((l) => JSON.parse(l)).find((r) => r.level === 'warn')
    expect(warn).toMatchObject({ data: { cron: '*/7 * * * *' } })
    expect(warn.msg).toMatch(/unknown cron/i)
  })

  test('worker scheduled logs a non-binding startup error before rethrowing', async () => {
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((l: unknown) => {
      errors.push(String(l))
    })
    try {
      // APP_SECRET too short: parseEnv throws (not a missing binding)
      const bad = { ...workerEnv, APP_SECRET: 'short' }
      const ctx = createExecutionContext()
      await expect(
        worker.scheduled(
          createScheduledController({ scheduledTime: 0, cron: QUARTER_CRON }),
          bad,
          ctx,
        ),
      ).rejects.toThrow()
      await waitOnExecutionContext(ctx)
    } finally {
      spy.mockRestore()
    }
    expect(errors).toHaveLength(1)
    const rec = JSON.parse(errors[0] as string)
    expect(rec).toMatchObject({ level: 'error', data: { cron: QUARTER_CRON } })
    expect(rec.msg).toMatch(/startup failed/i)
    expect(JSON.stringify(rec)).toContain('APP_SECRET')
    expect(JSON.stringify(rec)).not.toContain('"short"')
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
  test('the 5-minute cron resolves, closes and warns 10 tickets each within the D1 budget', async () => {
    // A backup in its table phase, so this invocation's backup step reads a full set of pages
    // (D1 storage is shared within this file: an earlier test may have scheduled one).
    await env.DB.prepare('DELETE FROM backups').run()
    const job = await createBackupJob(
      { db: createD1Db(env.DB), dialect: 'd1', now: () => Date.now() } as unknown as AppDeps,
      { trigger: 'manual', includeAttachments: false, createdBy: 'a5-admin' },
    )
    await runCron(AUTOMATION_CRON, Date.now(), workerEnv) // the manifest step
    const now = Date.now()
    const DAY = 86_400_000
    const old = now - 9 * DAY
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
    const user = 'a5-user'
    const agent = 'a5-agent'
    const seed = [
      env.DB.prepare(
        'INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, locale, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?), (?,?,?,?,?,?,?,?,?)',
      ).bind(
        ...[user, 601, 'a5u@x.com', 'a5u', 'user', 'active', 'en', old, old],
        ...[agent, 602, 'a5a@x.com', 'a5a', 'user', 'active', 'en', old, old],
      ),
      env.DB.prepare(
        'INSERT INTO team_members (id, user_id, sub2api_user_id, email_lower, role, active, created_at) VALUES (?,?,?,?,?,?,?)',
      ).bind('a5-tm', agent, 602, 'a5a@x.com', 'agent', 1, old),
      env.DB.prepare(
        'INSERT INTO categories (id, name_zh, name_en, created_at, updated_at) VALUES (?,?,?,?,?)',
      ).bind('a5-cat', '计费', 'Billing', old, old),
    ]
    const ticket = (
      i: number,
      status: string,
      changedAt: number,
      dues: [number | null, number | null],
    ) =>
      env.DB.prepare(
        `INSERT INTO tickets (id, number, requester_id, subject, category_id, priority, status,
          assignee_id, created_at, updated_at, last_activity_at, status_changed_at,
          first_response_due_at, resolve_due_at, sla_paused_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).bind(
        `a5-t-${i}`,
        1000 + i,
        user,
        `Help ${i}`,
        'a5-cat',
        'normal',
        status,
        agent,
        old,
        changedAt,
        changedAt,
        changedAt,
        dues[0],
        dues[1],
        status === 'waiting_user' ? changedAt : null,
      )
    // Retention at its maximum: every table has rows to delete and a ticket closed 31 days ago
    // still has an image (settings 1 + deletes 1 + attachment select 1 + mark 1).
    seed.push(
      env.DB.prepare(
        `INSERT INTO settings (key, value_json, updated_at) VALUES ('retention', ?, ?)
         ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
      ).bind(JSON.stringify({ outboxDays: 7, auditDays: 30, closedAttachmentDays: 30 }), now),
      env.DB.prepare(
        `INSERT INTO tickets (id, number, requester_id, subject, category_id, priority, status,
          created_at, updated_at, last_activity_at, closed_at, status_changed_at)
          VALUES ('a5-closed', 1099, ?, 'Old', 'a5-cat', 'normal', 'closed', ?, ?, ?, ?, ?)`,
      ).bind(user, now - 40 * DAY, now - 31 * DAY, now - 31 * DAY, now - 31 * DAY, now - 31 * DAY),
      env.DB.prepare(
        `INSERT INTO messages (id, ticket_id, author_id, kind, body, created_at)
          VALUES ('a5-closed-m', 'a5-closed', ?, 'reply', 'image', ?)`,
      ).bind(user, now - 40 * DAY),
      env.DB.prepare(
        `INSERT INTO attachments (id, uploader_id, ticket_id, message_id, storage_key, mime, size,
          created_at) VALUES (?, ?, 'a5-closed', 'a5-closed-m', ?, 'image/png', 3, ?)`,
      ).bind(A5_ATT, user, A5_KEY, now - 40 * DAY),
      env.DB.prepare(
        `INSERT INTO audit_logs (id, action, target_type, target_id, created_at)
          VALUES ('a5-audit', 'ticket.update', 'ticket', 'x', ?)`,
      ).bind(now - 31 * DAY),
    )
    await env.ATTACHMENTS.put(A5_KEY, new Uint8Array([1, 2, 3]))
    for (let i = 0; i < 10; i++) {
      seed.push(ticket(i, 'waiting_user', old, [old + 1, old + 2 * DAY]))
      seed.push(ticket(10 + i, 'resolved', old, [null, null]))
      seed.push(ticket(20 + i, 'open', now - 60_000, [now + 30 * 60_000, now + DAY]))
    }
    await env.DB.batch(seed)

    // the first 5-minute tick of an hour: retention runs (once an hour)
    const m = await runCronMeasured(AUTOMATION_CRON, Math.floor(now / HOUR_MS) * HOUR_MS, workerEnv)

    const statuses = await env.DB.prepare(
      `SELECT status, count(*) AS n, count(sla_warned_at) AS warned FROM tickets
        WHERE id LIKE 'a5-t-%' GROUP BY status ORDER BY status`,
    ).all<{ status: string; n: number; warned: number }>()
    expect(statuses.results).toEqual([
      { status: 'closed', n: 10, warned: 0 },
      { status: 'open', n: 10, warned: 10 },
      { status: 'resolved', n: 10, warned: 0 },
    ])
    const kinds = await env.DB.prepare(
      `SELECT kind, count(*) AS n FROM notification_events WHERE ticket_id LIKE 'a5-t-%'
        GROUP BY kind ORDER BY kind`,
    ).all<{ kind: string; n: number }>()
    expect(kinds.results).toEqual([
      { kind: 'sla_warning', n: 10 },
      { kind: 'ticket_resolved', n: 10 },
    ])
    // Workers Free: at most 50 D1 queries per invocation. Each component of the 5-minute cron
    // separately (automation exactly, backup within its bound), then the whole invocation.
    expect(sumOf(m, AUTOMATION_JOBS)).toBe(EXPECTED_AUTOMATION_D1_QUERIES)
    expect(m.perJob.purgeRetention).toBeLessThanOrEqual(EXPECTED_RETENTION_D1_QUERIES)
    expect(m.perJob.backupTick).toBeLessThanOrEqual(EXPECTED_BACKUP_D1_QUERIES)
    expect(m.total).toBeLessThanOrEqual(FIVE_MINUTE_CRON_D1_QUERIES_MAX)
    // D1 Free: 100,000 rows written per day. A backup step writes only its job row; automation
    // at its per-run maximum (10 tickets per job) is bounded by the tickets it changes.
    expect(m.writtenPerJob.backupTick).toBeLessThanOrEqual(BACKUP_STEP_D1_ROWS_WRITTEN_MAX)
    expect(sumOf({ ...m, perJob: m.writtenPerJob }, AUTOMATION_JOBS)).toBeLessThanOrEqual(
      AUTOMATION_D1_ROWS_WRITTEN_MAX,
    )
    // retention did its work in the same invocation
    expect(await env.ATTACHMENTS.get(A5_KEY)).toBeNull()
    const purged = await env.DB.prepare('SELECT purged_at FROM attachments WHERE id = ?')
      .bind(A5_ATT)
      .first<{ purged_at: number | null }>()
    expect(purged?.purged_at).toBeGreaterThanOrEqual(now)
    expect(
      await env.DB.prepare("SELECT id FROM audit_logs WHERE id = 'a5-audit'").first(),
    ).toBeNull()
    const state = await env.DB.prepare('SELECT status, state_json FROM backups WHERE id = ?')
      .bind(job.id)
      .first<{ status: string; state_json: string }>()
    // the step read six tables (one page each)
    expect(state?.status).toBe('running')
    expect(JSON.parse(state?.state_json ?? '{}')).toMatchObject({ phase: 'tables', table: 6 })
  })

  test('retention on D1: once an hour; at its maximum 50 rows per table and 10 attachments in ≤ 6 queries and a bounded rows_written', async () => {
    const now = Date.now()
    const old = now - 100 * DAY_MS
    const hour = Math.floor(now / HOUR_MS) * HOUR_MS
    try {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO settings (key, value_json, updated_at) VALUES ('retention', ?, ?)
         ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
        ).bind(JSON.stringify({ outboxDays: 7, auditDays: 30, closedAttachmentDays: 30 }), now),
        env.DB.prepare(
          `INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, created_at,
          updated_at) VALUES ('r-u', 851, 'r@x.com', 'r', 'user', 'active', ?, ?)`,
        ).bind(old, old),
        env.DB.prepare(
          `INSERT INTO categories (id, name_zh, name_en, created_at, updated_at)
          VALUES ('r-cat', '计费', 'Billing', ?, ?)`,
        ).bind(old, old),
        env.DB.prepare(
          `INSERT INTO tickets (id, number, requester_id, subject, category_id, priority, status,
          created_at, updated_at, last_activity_at, closed_at, status_changed_at)
          VALUES ('r-t', 1199, 'r-u', 'Old', 'r-cat', 'normal', 'closed', ?, ?, ?, ?, ?)`,
        ).bind(old, old, old, old, old),
        env.DB.prepare(
          `INSERT INTO messages (id, ticket_id, author_id, kind, body, created_at)
          VALUES ('r-m', 'r-t', 'r-u', 'reply', 'images', ?)`,
        ).bind(old),
        env.DB.prepare(
          `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 11)
         INSERT INTO attachments (id, uploader_id, ticket_id, message_id, storage_key, mime, size,
           created_at)
         SELECT printf('0190c000-0000-7000-8000-%012d', x), 'r-u', 'r-t', 'r-m',
           printf('att/2026/01/0190c000-0000-7000-8000-%012d', x), 'image/png', 3, ? + x FROM n`,
        ).bind(old),
        env.DB.prepare(
          `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 51)
         INSERT INTO audit_logs (id, action, target_type, target_id, created_at)
         SELECT 'r-audit-' || x, 'ticket.update', 'ticket', 'x', ? + x FROM n`,
        ).bind(old),
        env.DB.prepare(
          `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 51)
         INSERT INTO notification_events (id, ticket_id, recipient_id, kind, created_at, outbox_id)
         SELECT 'r-ev-' || x, 'r-t', 'r-u', 'agent_replied', ? + x, 'skipped' FROM n`,
        ).bind(old),
        env.DB.prepare(
          `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 51)
         INSERT INTO email_outbox (id, kind, to_email, locale, subject, text_body, html_body,
           headers_json, status, created_at, updated_at)
         SELECT 'r-ob-' || x, 'agent_replied', 'r@x.com', 'en', 's', 't', 'h', '{}', 'sent',
           ? + x, ? + x FROM n`,
        ).bind(old, old),
      ])
      for (let x = 1; x <= 11; x++) {
        await env.ATTACHMENTS.put(
          `att/2026/01/0190c000-0000-7000-8000-${String(x).padStart(12, '0')}`,
          new Uint8Array([1]),
        )
      }
      // Not the first tick of the hour: retention costs nothing and touches nothing.
      const off = await runCronMeasured(AUTOMATION_CRON, hour + 5 * 60_000, workerEnv)
      expect(off.perJob.purgeRetention).toBe(0)
      expect(
        off.logs.find((l) => l.msg === 'scheduled job finished' && l.data?.job === 'purgeRetention')
          ?.data,
      ).toMatchObject({ skipped: 1 })
      const untouched = await env.DB.prepare(
        "SELECT count(*) AS n FROM audit_logs WHERE id LIKE 'r-audit-%'",
      ).first<{ n: number }>()
      expect(untouched?.n).toBe(51)

      const m = await runCronMeasured(AUTOMATION_CRON, hour, workerEnv)
      expect(m.perJob.purgeRetention).toBeLessThanOrEqual(EXPECTED_RETENTION_D1_QUERIES)
      expect(m.total).toBeLessThanOrEqual(FIVE_MINUTE_CRON_D1_QUERIES_MAX)
      // D1 Free: 100,000 rows written per day, index entries included; retention runs 24 times.
      expect(m.writtenPerJob.purgeRetention).toBeLessThanOrEqual(RETENTION_D1_ROWS_WRITTEN_MAX)
      const done = m.logs.find(
        (l) => l.msg === 'scheduled job finished' && l.data?.job === 'purgeRetention',
      )
      expect(done?.data).toMatchObject({
        events: RETENTION_BATCH_D1,
        outbox: RETENTION_BATCH_D1,
        audit: RETENTION_BATCH_D1,
        attachments: 10,
        storageDown: 0,
      })
      const left = await env.DB.prepare(
        `SELECT (SELECT count(*) FROM audit_logs WHERE id LIKE 'r-audit-%') AS a,
        (SELECT count(*) FROM notification_events WHERE id LIKE 'r-ev-%') AS e,
        (SELECT count(*) FROM email_outbox WHERE id LIKE 'r-ob-%') AS o,
        (SELECT count(*) FROM attachments WHERE ticket_id = 'r-t' AND purged_at IS NULL) AS p`,
      ).first<{ a: number; e: number; o: number; p: number }>()
      expect(left).toEqual({ a: 1, e: 1, o: 1, p: 1 })
      // the 11th (youngest) image is still there; the other ten are gone
      expect(
        await env.ATTACHMENTS.get('att/2026/01/0190c000-0000-7000-8000-000000000011'),
      ).not.toBeNull()
      expect(
        await env.ATTACHMENTS.get('att/2026/01/0190c000-0000-7000-8000-000000000001'),
      ).toBeNull()
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = 'retention'").run()
    }
  })

  test('the 15-minute cron at its maximum (41 orphans, 5000+ stale rate limits) stays within the D1 limit', async () => {
    const old = Date.now() - 49 * 3600 * 1000
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, created_at,
          updated_at) VALUES ('q-u', 801, 'q@x.com', 'q', 'user', 'active', ?, ?)`,
      ).bind(old, old),
      env.DB.prepare(
        `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 41)
         INSERT INTO attachments (id, uploader_id, storage_key, mime, size, created_at)
         SELECT printf('0190b000-0000-7000-8000-%012d', x), 'q-u',
           printf('att/2026/01/0190b000-0000-7000-8000-%012d', x), 'image/png', 3, ? + x FROM n`,
      ).bind(old),
      env.DB.prepare(
        `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 5001)
         INSERT INTO rate_limits (key, window_start, count) SELECT 'stale-' || x, ?, 1 FROM n`,
      ).bind(old),
    ])
    const m = await runCronMeasured(QUARTER_CRON, Date.now(), workerEnv)
    expect(m.perJob).toEqual({ purgeOrphanAttachments: 41, sweepRateLimits: 5 })
    expect(m.total).toBeLessThanOrEqual(50)
    expect(m.total).toBe(EXPECTED_QUARTER_D1_QUERIES)
    const left = await env.DB.prepare(
      `SELECT (SELECT count(*) FROM attachments WHERE id LIKE '0190b000-%') AS a,
        (SELECT count(*) FROM rate_limits WHERE key LIKE 'stale-%') AS r`,
    ).first<{ a: number; r: number }>()
    expect(left).toEqual({ a: 1, r: 1 })
  })
})

/**
 * coalesce (settings 1 + groups 1 + events 1 + users 1 + tickets 1 + templates 1 + 10 batches
 * + existence check 1 = 17) + deliver (config 1 + release 1 + select 1 + 10 × (claim + result)
 * + health read 1 + health write 1 = 25).
 */
const EXPECTED_D1_QUERIES = 42

/**
 * slaWarnings (candidates 1 + email switch 1 + users 1 + prefs 1 + batch 1 + count 1 = 6)
 * + autoResolve (settings 1 + candidates 1 + SLA settings 1 + email switch 1 + users 1 + prefs 1
 * + batch 1 + count 1 = 8) + autoClose (settings 1 + candidates 1 + batch 1 + count 1 = 4)
 * + purgePresence 1. Independent of the number of tickets (≤ 10 per job on D1).
 */
const EXPECTED_AUTOMATION_D1_QUERIES = 19

/**
 * rows_written of one retention run at its D1 maximum (RETENTION_BATCH_D1 rows from each of three
 * tables, each delete also writing its index entries, plus 10 attachment marks). 24 runs a day stay
 * far below D1 Free's 100,000 rows written per day.
 */
const RETENTION_D1_ROWS_WRITTEN_MAX = 1000

/** rows_written of one backup step (measured 3: the step's lease and its write-back). */
const BACKUP_STEP_D1_ROWS_WRITTEN_MAX = 10

/**
 * rows_written of the automation jobs with 10 tickets each to warn, resolve and close (measured
 * 270: about 5, 13 and 9 per ticket with their events). A ticket is changed once per transition,
 * so a day's total follows the tickets that change state, not the 288 runs.
 */
const AUTOMATION_D1_ROWS_WRITTEN_MAX = 400

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const A5_ATT = '0190d000-0000-7000-8000-000000000001'
const A5_KEY = `att/2026/01/${A5_ATT}`

/**
 * The whole 5-minute cron: automation 19 + retention ≤ 6 (EXPECTED_RETENTION_D1_QUERIES)
 * + backup ≤ 13 (EXPECTED_BACKUP_D1_QUERIES), two below the 40-query budget.
 */
const FIVE_MINUTE_CRON_D1_QUERIES_MAX = 38

/**
 * Measured (was estimated in P3): purgeOrphanAttachments (select 1 + 40 deletes = 41)
 * + sweepRateLimits (5 batches of 1000 = 5). R2 deletes are not D1 queries.
 */
const EXPECTED_QUARTER_D1_QUERIES = 46
