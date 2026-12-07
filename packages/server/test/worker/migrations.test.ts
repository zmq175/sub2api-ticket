import { env } from 'cloudflare:workers'
import { expect, test } from 'vitest'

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
