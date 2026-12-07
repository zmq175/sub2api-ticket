import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'
import { canonicalDump } from '../../src/backup/canonical'
import { gunzip } from '../../src/backup/gzip'
import {
  BACKUP_D1_PAID_MAX_STEPS,
  BACKUP_KILLS_AT_MIN,
  BACKUP_SLICE_ROWS_MIN,
  createBackupJob,
  EXPECTED_BACKUP_D1_QUERIES,
  segmentKey,
} from '../../src/backup/job'
import { parseTar } from '../../src/backup/tar'
import { createD1Db } from '../../src/db/d1'
import type { AppDeps } from '../../src/deps'
import { startsBackupNow } from '../../src/runtime/worker'
import { AUTOMATION_JOBS, type CronMeasure, runCronMeasured, sumOf } from './cron'

const workerEnv = {
  ...env,
  SUB2API_BASE_URL: 'https://sub2api.test',
  PUBLIC_URL: 'https://tickets.test',
  APP_SECRET: 'x'.repeat(40),
}
const AUTOMATION_CRON = '*/5 * * * *'
/** EXPECTED_AUTOMATION_D1_QUERIES in scheduled.test.ts. */
const AUTOMATION_MAX = 19
/** Automation 19 + retention ≤ 6 + backup ≤ 13 (Global Constraints: 2 below the 40 budget). */
const FIVE_MINUTE_CRON_MAX = 38
const DAY = 86_400_000

const db = createD1Db(env.DB)
const deps = { db, dialect: 'd1', now: () => Date.now() } as unknown as AppDeps

/**
 * About 3000 rows, plus 10 waiting tickets the automation resolves in the same invocations. D1
 * storage is shared by the tests of a file: ids carry the prefix `p` and numbers the offset `o`.
 */
async function seed(p: string, o: number): Promise<void> {
  const now = Date.now()
  const old = now - 9 * DAY
  await env.DB.batch([
    env.DB.prepare('DELETE FROM backups'),
    env.DB.prepare(
      `INSERT INTO settings (key, value_json, updated_at) VALUES ('backup', ?, ?)
        ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
    ).bind(
      JSON.stringify({ enabled: false, time: '03:00', keep: 30, includeAttachments: false }),
      old,
    ),
    env.DB.prepare(
      `INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, created_at,
        updated_at) VALUES (?, ?, ?, 'b', 'user', 'active', ?, ?)`,
    ).bind(`${p}-u`, 700 + o, `${p}@x.com`, old, old),
    env.DB.prepare(
      `INSERT INTO categories (id, name_zh, name_en, created_at, updated_at)
        VALUES (?, '计费', 'Billing', ?, ?)`,
    ).bind(`${p}-cat`, old, old),
    env.DB.prepare(
      `WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x + 1 FROM n WHERE x < 999)
       INSERT INTO tickets (id, number, requester_id, subject, category_id, priority, status,
         created_at, updated_at, last_activity_at)
       SELECT ? || printf('-t-%05d', x), ? + x, ? || '-u', 'Ticket ' || x, ? || '-cat', 'normal',
         'open', ? + x, ? + x, ? + x FROM n`,
    ).bind(p, 10_000 * (o + 1), p, p, old, old, old),
    env.DB.prepare(
      `WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x + 1 FROM n WHERE x < 1999)
       INSERT INTO messages (id, ticket_id, author_id, kind, body, created_at)
       SELECT ? || printf('-m-%05d', x), ? || printf('-t-%05d', x % 1000), ? || '-u', 'reply',
         'message body ' || x, ? + x FROM n`,
    ).bind(p, p, p, old),
    // waiting on the user for 9 days: auto-resolved by the automation
    env.DB.prepare(
      `WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x + 1 FROM n WHERE x < 9)
       INSERT INTO tickets (id, number, requester_id, subject, category_id, priority, status,
         created_at, updated_at, last_activity_at, status_changed_at, sla_paused_at)
       SELECT ? || printf('-w-%02d', x), ? + 5000 + x, ? || '-u', 'Waiting ' || x, ? || '-cat',
         'normal', 'waiting_user', ?, ?, ?, ?, ? FROM n`,
    ).bind(p, 10_000 * (o + 1), p, p, old, old, old, old, old),
  ])
}

async function jobStatus(id: string) {
  return env.DB.prepare(
    `SELECT status, error_code, error, segments, size_bytes, slice_rows, kills FROM backups
      WHERE id = ?`,
  )
    .bind(id)
    .first<{
      status: string
      error_code: string | null
      error: string | null
      segments: number
      size_bytes: number
      slice_rows: number
      kills: number
    }>()
}

function expectWithinBudget(m: CronMeasure) {
  expect(sumOf(m, AUTOMATION_JOBS)).toBeLessThanOrEqual(AUTOMATION_MAX)
  expect(m.perJob.backupTick).toBeDefined()
  expect(m.perJob.backupTick).toBeLessThanOrEqual(EXPECTED_BACKUP_D1_QUERIES)
  expect(m.total).toBeLessThanOrEqual(FIVE_MINUTE_CRON_MAX)
}

describe('backups on D1 and R2', () => {
  test('a 3000-row backup advances one step per 5-minute cron within the D1 budget and reads back as canonicalDump', async () => {
    await seed('b', 0)
    const job = await createBackupJob(deps, {
      trigger: 'manual',
      includeAttachments: false,
      createdBy: 'b-u',
    })
    const runs: CronMeasure[] = []
    for (let i = 0; i < 30; i++) {
      const m = await runCronMeasured(AUTOMATION_CRON, Date.now(), workerEnv)
      runs.push(m)
      expectWithinBudget(m)
      if ((await jobStatus(job.id))?.status === 'done') break
    }
    const row = await jobStatus(job.id)
    expect(row?.status).toBe('done')
    // one step per invocation: manifest, then several table steps
    expect(runs.length).toBeGreaterThan(3)
    // the automation did its work alongside the backup
    const resolved = await env.DB.prepare(
      `SELECT count(*) AS n FROM tickets WHERE id LIKE 'b-w-%' AND status = 'resolved'`,
    ).first<{ n: number }>()
    expect(resolved?.n).toBe(10)

    // R2 holds backups/<id>/00000.part …; decode segment by segment
    const listed = await env.ATTACHMENTS.list({ prefix: `backups/${job.id}/` })
    const keys = listed.objects.map((o) => o.key).sort()
    expect(keys).toEqual(
      Array.from({ length: row?.segments ?? 0 }, (_, i) => segmentKey(job.id, i)),
    )
    let size = 0
    const raw: Uint8Array[] = []
    for (const key of keys) {
      const obj = await env.ATTACHMENTS.get(key)
      const gz = new Uint8Array(await (obj as R2ObjectBody).arrayBuffer())
      size += gz.byteLength
      raw.push(await gunzip(gz))
    }
    expect(row?.size_bytes).toBe(size)
    async function* chunks() {
      for (const r of raw) yield r
    }
    const lines: Record<string, string[]> = {}
    const names: string[] = []
    for await (const e of parseTar(chunks())) {
      names.push(e.name)
      const m = /^tables\/([a-z_]+)\/\d{5}\.jsonl$/.exec(e.name)
      if (!m) continue
      const t = m[1] as string
      lines[t] = [...(lines[t] ?? []), ...new TextDecoder().decode(e.data).split('\n').slice(0, -1)]
    }
    expect(names[0]).toBe('manifest.json')
    expect(names.at(-1)).toBe('summary.json')
    const dump = await canonicalDump(db)
    // 2000 seeded messages + the 10 status-change messages of the auto-resolve
    expect((dump.messages ?? []).filter((l) => l.includes('"ticket_id":"b-'))).toHaveLength(2010)
    expect((dump.tickets ?? []).filter((l) => l.includes('"b-'))).toHaveLength(1010)
    for (const [t, want] of Object.entries(dump)) {
      expect([...(lines[t] ?? [])].sort(), t).toEqual(want)
    }
  })

  test('killed-step simulation on D1 reaches CPU_LIMIT without exceeding the query budget', async () => {
    await seed('k', 1)
    const job = await createBackupJob(deps, {
      trigger: 'manual',
      includeAttachments: false,
      createdBy: 'k-u',
    })
    expectWithinBudget(await runCronMeasured(AUTOMATION_CRON, Date.now(), workerEnv))
    /** The previous step's marker is still set and its lease has run out: it was killed. */
    const killed = (extra = '', ...binds: number[]) =>
      env.DB.prepare(`UPDATE backups SET step_started_at = ?, lease_until = ?${extra} WHERE id = ?`)
        .bind(Date.now() - 300_000, Date.now() - 1, ...binds, job.id)
        .run()
    const run = async () => {
      const m = await runCronMeasured(AUTOMATION_CRON, Date.now(), workerEnv)
      expectWithinBudget(m)
      // the automation still ran in the same invocation
      for (const j of AUTOMATION_JOBS) expect(m.perJob).toHaveProperty(j)
    }
    // a kill halves the slice down to the minimum
    await killed(', slice_rows = ?', 2 * BACKUP_SLICE_ROWS_MIN)
    await run()
    expect(await jobStatus(job.id)).toMatchObject({ slice_rows: BACKUP_SLICE_ROWS_MIN, kills: 0 })
    // a kill at the minimum whose next step finishes: the count starts again
    await killed()
    await run()
    expect(await jobStatus(job.id)).toMatchObject({ status: 'running', kills: 0 })
    // a third kill in a row (each killed step's write-back never happens, so the two before it
    // are set directly)
    await killed(', kills = ?', 2)
    await run()
    expect(await jobStatus(job.id)).toMatchObject({
      status: 'failed',
      error_code: 'CPU_LIMIT',
      error: `Steps were stopped by the platform ${BACKUP_KILLS_AT_MIN} times in a row at ${BACKUP_SLICE_ROWS_MIN} rows per step`,
      kills: 3,
      slice_rows: BACKUP_SLICE_ROWS_MIN,
    })
  })

  test('on Workers Paid one cron runs the whole 3000-row backup, within the per-invocation budget', async () => {
    await seed('q', 2)
    const job = await createBackupJob(deps, {
      trigger: 'manual',
      includeAttachments: false,
      createdBy: 'q-u',
    })
    const m = await runCronMeasured(AUTOMATION_CRON, Date.now(), {
      ...workerEnv,
      WORKERS_PLAN: 'paid',
    })
    expect(await jobStatus(job.id)).toMatchObject({ status: 'done', error_code: null })
    // Paid allows 1000 D1 queries per invocation: the backup stays well inside it
    expect(m.perJob.backupTick).toBeLessThanOrEqual(
      BACKUP_D1_PAID_MAX_STEPS * 10 + EXPECTED_BACKUP_D1_QUERIES,
    )
    expect(m.perJob.backupTick).toBeGreaterThan(EXPECTED_BACKUP_D1_QUERIES)
    expect(sumOf(m, AUTOMATION_JOBS)).toBeLessThanOrEqual(AUTOMATION_MAX)
  })

  test('Workers Paid starts a backup right after an admin creates or deletes one', () => {
    const ok = new Response(null, { status: 202 })
    const at = (method: string, path: string, res = ok) =>
      startsBackupNow(new Request(`https://tickets.test${path}`, { method }), res)
    expect(at('POST', '/api/admin/backups')).toBe(true)
    expect(at('DELETE', '/api/admin/backups/01abc')).toBe(true)
    expect(at('POST', '/api/admin/backups', new Response(null, { status: 409 }))).toBe(false)
    expect(at('GET', '/api/admin/backups')).toBe(false)
    expect(at('POST', '/api/admin/backups/01abc/download-link')).toBe(false)
    expect(at('POST', '/api/admin/settings/backup')).toBe(false)
  })
})
