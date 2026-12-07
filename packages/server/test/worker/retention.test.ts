import { env } from 'cloudflare:workers'
import { expect, test } from 'vitest'
import { createD1Db } from '../../src/db/d1'
import type { AppDeps } from '../../src/deps'
import {
  ATTACHMENT_SCAN_D1,
  EXPECTED_RETENTION_D1_QUERIES,
  purgeRetention,
} from '../../src/domain/retention'
import { parseEnv } from '../../src/env'
import { createLogger } from '../../src/logging/logger'
import { createR2Store } from '../../src/storage/r2'
import { countingD1 } from './counting-d1'

const DAY = 86_400_000

/**
 * D1 Free counts rows read per day (5 M): an hourly run over a large, mostly unexpired history must
 * read about what it deletes, not the tables. Seeded: 2000 recent rows in each of the outbox,
 * events and audit tables, 1000 closed tickets whose files were purged long ago, 500 open tickets
 * with recent files and 1000 old files (tickets that never close: auto-close off); expired:
 * 3 + 3 + 3 rows and 2 files. The closed-file scan reads one window (ATTACHMENT_SCAN_D1 files and
 * their tickets), not every old file.
 */
const ROWS_READ_MAX = 2 * ATTACHMENT_SCAN_D1 + 100

test('a retention run over mostly unexpired data reads only the expired candidates (meta.rows_read)', async () => {
  const now = Date.now()
  const old = now - 100 * DAY
  const recent = now - DAY
  const range = (n: number) =>
    `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${n})`
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO settings (key, value_json, updated_at) VALUES ('retention', ?, ?)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json`,
    ).bind(JSON.stringify({ outboxDays: 7, auditDays: 30, closedAttachmentDays: 30 }), now),
    env.DB.prepare(
      `INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, created_at,
        updated_at) VALUES ('rr-u', 861, 'rr@x.com', 'rr', 'user', 'active', ?, ?)`,
    ).bind(old, old),
    env.DB.prepare(
      `INSERT INTO categories (id, name_zh, name_en, created_at, updated_at)
        VALUES ('rr-cat', '计费', 'Billing', ?, ?)`,
    ).bind(old, old),
    // 1000 tickets closed 100 days ago, files purged long since; 500 open tickets, recent files
    env.DB.prepare(
      `${range(1500)} INSERT INTO tickets (id, number, requester_id, subject, category_id,
         priority, status, created_at, updated_at, last_activity_at, closed_at)
       SELECT 'rr-t-' || x, 20000 + x, 'rr-u', 's', 'rr-cat', 'normal',
         CASE WHEN x <= 1000 THEN 'closed' ELSE 'open' END, ?, ?, ?,
         CASE WHEN x <= 1000 THEN ? END FROM n`,
    ).bind(old, old, old, old),
    env.DB.prepare(
      `${range(1500)} INSERT INTO attachments (id, uploader_id, ticket_id, storage_key, mime, size,
         created_at, purged_at)
       SELECT printf('0190e000-0000-7000-8000-%012d', x), 'rr-u', 'rr-t-' || x,
         printf('att/2026/01/0190e000-0000-7000-8000-%012d', x), 'image/png', 1,
         CASE WHEN x <= 1000 THEN ? - x ELSE ? END, CASE WHEN x <= 1000 THEN ? END FROM n`,
    ).bind(old - DAY, recent, old),
    // expired: 2 unpurged files on tickets closed 100 days ago
    env.DB.prepare(
      `${range(2)} INSERT INTO attachments (id, uploader_id, ticket_id, storage_key, mime, size,
         created_at)
       SELECT printf('0190e001-0000-7000-8000-%012d', x), 'rr-u', 'rr-t-' || x,
         printf('att/2026/01/0190e001-0000-7000-8000-%012d', x), 'image/png', 1, ? FROM n`,
    ).bind(old - DAY),
    // 1000 old files of open tickets, uploaded after the expired ones (auto-close off: they stay)
    env.DB.prepare(
      `${range(1000)} INSERT INTO attachments (id, uploader_id, ticket_id, storage_key, mime, size,
         created_at)
       SELECT printf('0190e002-0000-7000-8000-%012d', x), 'rr-u', 'rr-t-' || (1001 + x % 500),
         printf('att/2026/01/0190e002-0000-7000-8000-%012d', x), 'image/png', 1, ? + x FROM n`,
    ).bind(old),
    env.DB.prepare(
      `${range(2003)} INSERT INTO email_outbox (id, kind, to_email, locale, subject, text_body,
         html_body, headers_json, status, created_at, updated_at)
       SELECT 'rr-ob-' || x, 'agent_replied', 'rr@x.com', 'en', 's', 't', 'h', '{}', 'sent',
         CASE WHEN x <= 3 THEN ? ELSE ? END, ? FROM n`,
    ).bind(old, recent, recent),
    env.DB.prepare(
      `${range(2003)} INSERT INTO notification_events (id, ticket_id, recipient_id, kind,
         created_at, outbox_id)
       SELECT 'rr-ev-' || x, 'rr-t-1', 'rr-u', 'agent_replied',
         CASE WHEN x <= 3 THEN ? ELSE ? END, 'skipped' FROM n`,
    ).bind(old, recent),
    env.DB.prepare(
      `${range(2003)} INSERT INTO audit_logs (id, action, target_type, target_id, created_at)
       SELECT 'rr-audit-' || x, 'ticket.update', 'ticket', 'x',
         CASE WHEN x <= 3 THEN ? ELSE ? END FROM n`,
    ).bind(old, recent),
  ])
  try {
    const counted = countingD1(env.DB)
    const deps = {
      db: createD1Db(counted.db),
      dialect: 'd1',
      env: parseEnv({
        SUB2API_BASE_URL: 'https://sub2api.test',
        PUBLIC_URL: 'https://tickets.test',
        APP_SECRET: 'x'.repeat(40),
        DB_DRIVER: 'd1',
      }),
      now: () => now,
      logger: createLogger('error'),
      storage: createR2Store(env.ATTACHMENTS),
    } as unknown as AppDeps
    const r = await purgeRetention(deps)
    expect(r).toEqual({ events: 3, outbox: 3, audit: 3, attachments: 2, storageDown: 0 })
    expect(counted.count()).toBeLessThanOrEqual(EXPECTED_RETENTION_D1_QUERIES)
    // about 11 k rows in the four tables; the run reads one window of files and a few dozen more
    expect(counted.rowsRead()).toBeLessThanOrEqual(ROWS_READ_MAX)
    // the next run goes on after the window: still one window of rows read
    const before = counted.rowsRead()
    expect(await purgeRetention(deps)).toMatchObject({ attachments: 0 })
    expect(counted.rowsRead() - before).toBeLessThanOrEqual(ROWS_READ_MAX)
  } finally {
    await env.DB.prepare(
      "DELETE FROM settings WHERE key IN ('retention', 'retention.cursor')",
    ).run()
  }
})
