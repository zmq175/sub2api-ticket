import { env } from 'cloudflare:workers'
import { expect, test } from 'vitest'
import { GunzipError, gunzip, gzip } from '../../src/backup/gzip'
import { currentSchema, readTablePage } from '../../src/backup/rows'
import { BACKUP_TABLES } from '../../src/backup/tables'
import { parseTar, TAR_EOF, tarEntry } from '../../src/backup/tar'
import { createD1Db } from '../../src/db/d1'
import { liveSchema, NOT_EXPORTED, seedOneRowPerTable } from '../fixtures/backup-seed'

// Ruling T13-1 on D1: 0005's status_changed_at backfill runs as written (strftime('%s','now')) and
// starts the auto-resolve/close clock of waiting_user and resolved tickets at the migration.
test('0005 backfill stamps waiting_user and resolved tickets with the migration time on D1', async () => {
  const migration = env.TEST_MIGRATIONS.find((m) => m.name === '0005_workspace.sql')
  const backfill = migration?.queries.find((q) => /UPDATE tickets SET status_changed_at/.test(q))
  expect(backfill).toBeDefined()

  await env.DB.prepare(
    'INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
  )
    .bind('mig-u', 901, 'mig@x.com', 'mig', 'user', 'active', 1, 1)
    .run()
  const category = await env.DB.prepare('SELECT id FROM categories LIMIT 1').first<{ id: string }>()
  const insert = env.DB.prepare(
    `INSERT INTO tickets (id, number, requester_id, subject, category_id, priority, status,
       created_at, updated_at, last_activity_at, resolved_at, closed_at)
     VALUES (?, ?, 'mig-u', 's', ?, 'normal', ?, 10, ?, ?, ?, ?)`,
  )
  await env.DB.batch([
    insert.bind('mig-1', 9001, category?.id, 'open', 100, 100, null, null),
    insert.bind('mig-2', 9002, category?.id, 'waiting_user', 200, 200, null, null),
    insert.bind('mig-3', 9003, category?.id, 'resolved', 350, 350, 300, null),
    insert.bind('mig-4', 9004, category?.id, 'closed', 450, 450, 300, 400),
  ])

  const before = Math.floor(Date.now() / 1000) * 1000
  await env.DB.prepare(backfill ?? '').run()
  const after = Date.now()

  const rows = await env.DB.prepare(
    "SELECT id, status_changed_at AS at FROM tickets WHERE id LIKE 'mig-%' ORDER BY id",
  ).all<{ id: string; at: number }>()
  const at = Object.fromEntries(rows.results.map((r) => [r.id, r.at]))
  expect(at['mig-1']).toBe(100)
  expect(at['mig-4']).toBe(400)
  for (const id of ['mig-2', 'mig-3']) {
    expect(at[id]).toBeGreaterThanOrEqual(before)
    expect(at[id]).toBeLessThanOrEqual(after)
  }
})

test('0006 on D1: backups table, purged_at, indexes; one scheduled run per day', async () => {
  const indexes = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all<{
    name: string
  }>()
  expect(indexes.results.map((r) => r.name)).toEqual(
    expect.arrayContaining([
      'backups_schedule_uq',
      'backups_active_uq',
      'backups_status_created_idx',
      'rate_limits_window_idx',
      'notification_events_created_idx',
      'attachments_unpurged_created_idx',
    ]),
  )
  const insert = env.DB.prepare(
    `INSERT INTO backups (id, status, trigger, scheduled_for, created_at, app_version, state_json,
       slice_rows, updated_at)
     VALUES (?, ?, ?, ?, 1, '0.0.0', '{}', 2000, 1)`,
  )
  await insert.bind('d1-b1', 'queued', 'schedule', '2026-12-08').run()
  await expect(insert.bind('d1-b2', 'done', 'schedule', '2026-12-08').run()).rejects.toThrow(
    /UNIQUE/,
  )
  await insert.bind('d1-b3', 'done', 'manual', null).run()
  await insert.bind('d1-b4', 'done', 'manual', null).run()
  // one active job at a time
  await expect(insert.bind('d1-b6', 'running', 'manual', null).run()).rejects.toThrow(/UNIQUE/)
  // The shape T2's ensureScheduledJob relies on: a conflicting scheduled insert is a no-op.
  const again = await env.DB.prepare(
    `INSERT INTO backups (id, status, trigger, scheduled_for, created_at, app_version, state_json,
       slice_rows, updated_at)
     SELECT 'd1-b5', 'queued', 'schedule', '2026-12-08', 1, '0.0.0', '{}', 2000, 1
     ON CONFLICT DO NOTHING`,
  ).run()
  expect(again.meta.changes).toBe(0)
  const n = await env.DB.prepare("SELECT count(*) AS n FROM backups WHERE id LIKE 'd1-b%'").first<{
    n: number
  }>()
  expect(n?.n).toBe(3)
})

test('BACKUP_TABLES matches the live D1 schema and pages there', async () => {
  const db = createD1Db(env.DB)
  await seedOneRowPerTable(db)
  const live = await liveSchema(db, 'd1')
  expect(live.get('attachments')).toContain('purged_at')
  for (const t of BACKUP_TABLES) {
    const page = await readTablePage(db, t, { after: null, limit: 1, asOf: null })
    expect(page.rows, t.name).toHaveLength(1)
    expect(Object.keys(page.rows[0] ?? {}).sort(), t.name).toEqual(live.get(t.name))
  }
  const exportable = [...live.keys()]
    .filter((n) => !NOT_EXPORTED.includes(n) && n !== 'sqlite_sequence' && !n.startsWith('_cf_'))
    .sort()
  expect(BACKUP_TABLES.map((t) => t.name).sort()).toEqual(exportable)

  // Composite-key paging with a row-value comparison works on D1.
  const ticketTags = BACKUP_TABLES.find((t) => t.name === 'ticket_tags')
  if (!ticketTags) throw new Error('ticket_tags')
  const first = await readTablePage(db, ticketTags, { after: null, limit: 1, asOf: null })
  expect(first.last).toEqual(['seed-t', 'seed-tag'])
  const next = await readTablePage(db, ticketTags, { after: first.last, limit: 1, asOf: null })
  expect(next).toEqual({ rows: [], last: null })

  expect(await currentSchema(db)).toEqual({ version: 6, migration: '0006_backup.sql' })
})

test('tar and gzip work in workerd', async () => {
  const data = new TextEncoder().encode('{"a":1}\n')
  const segment = await gzip(new Uint8Array([...tarEntry('manifest.json', data, 1), ...TAR_EOF]))
  const tar = await gunzip(segment)
  // Several members are rejected with the same error as on Node.
  const two = new Uint8Array([...segment, ...(await gzip(TAR_EOF))])
  await expect(gunzip(two)).rejects.toThrow(GunzipError)
  async function* once() {
    yield tar
  }
  const entries: { name: string; data: Uint8Array }[] = []
  for await (const e of parseTar(once())) entries.push(e)
  expect(entries.map((e) => [e.name, new TextDecoder().decode(e.data)])).toEqual([
    ['manifest.json', '{"a":1}\n'],
  ])
})
