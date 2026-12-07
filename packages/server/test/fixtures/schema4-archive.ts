// Node-only test fixture: a backup made by an older release, whose database stopped at
// 0004_email.sql (no 0005 columns such as tickets.status_changed_at; no tags, ticket_tags or
// canned_replies). Tables are exported with the generic `SELECT *` reader, so each row carries
// exactly the columns of schema 4.
import { join } from 'node:path'
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_NOTE,
  type BackupManifest,
  type BackupSummary,
} from '@sub2api-ticket/shared'
import { sql } from 'kysely'
import { encodeRow, readTablePage } from '../../src/backup/rows'
import { secretCheck } from '../../src/backup/secret-check'
import { BACKUP_TABLES } from '../../src/backup/tables'
import { createSqliteDb } from '../../src/db/dialects'
import { migrateNode } from '../../src/db/migrate'
import { migrationsDir } from '../../src/db/migrations-dir'
import { type Entry, jsonEntry, writeArchiveFile } from './archive-io'

export const SCHEMA4_MIGRATION = '0004_email.sql'
const T = 1_700_000_000_000
const enc = new TextEncoder()

/** Ticket ids by status, with the timestamps 0005's backfill reads. */
export const SCHEMA4_TICKETS = {
  open: { id: 's4-t-open', updatedAt: T + 10, closedAt: null },
  waitingUser: { id: 's4-t-wait', updatedAt: T + 20, closedAt: null },
  closed: { id: 's4-t-closed', updatedAt: T + 30, closedAt: T + 25 },
} as const

export async function buildSchema4Archive(
  dir: string,
  appSecret: string,
): Promise<{ file: string; manifest: BackupManifest }> {
  const db = createSqliteDb(':memory:')
  try {
    await migrateNode(db, 'sqlite', migrationsDir('sqlite'), { until: SCHEMA4_MIGRATION })
    const run = (q: string) => sql.raw(q).execute(db)
    await run(`UPDATE categories SET created_at = ${T}, updated_at = ${T}`)
    await run(`UPDATE counters SET value = 3 WHERE name = 'ticket_number'`)
    await run(`INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status,
      created_at, updated_at, locale) VALUES ('s4-u', 41, 'old@x.com', '老用户', 'user', 'active',
      ${T}, ${T}, 'zh')`)
    await run(`INSERT INTO team_members (id, user_id, sub2api_user_id, email_lower, role, active,
      created_by, created_at) VALUES ('s4-tm', 's4-u', 41, 'old@x.com', 'admin', 1, NULL, ${T})`)
    await run(`INSERT INTO settings (key, value_json, updated_at)
      VALUES ('general', '{"siteName":"旧站点"}', ${T})`)
    let n = 0
    for (const [status, t] of [
      ['open', SCHEMA4_TICKETS.open],
      ['waiting_user', SCHEMA4_TICKETS.waitingUser],
      ['closed', SCHEMA4_TICKETS.closed],
    ] as const) {
      n++
      await run(`INSERT INTO tickets (id, number, requester_id, subject, category_id, priority,
        status, assignee_id, context_json, created_at, updated_at, last_activity_at,
        first_response_at, resolved_at, closed_at, last_user_reply_at, last_agent_reply_at)
        VALUES ('${t.id}', ${n}, 's4-u', 'old ${status}', '00000000-0000-7000-8000-000000000001',
        'normal', '${status}', NULL, NULL, ${T}, ${t.updatedAt}, ${t.updatedAt}, NULL, NULL,
        ${t.closedAt ?? 'NULL'}, NULL, NULL)`)
    }
    await run(`INSERT INTO messages (id, ticket_id, author_id, kind, body, event_json, created_at)
      VALUES ('s4-m', 's4-t-open', 's4-u', 'reply', '旧消息 🎉', NULL, ${T})`)
    await run(`INSERT INTO attachments (id, uploader_id, ticket_id, message_id, storage_key, mime,
      size, width, height, filename, created_at, linked_at) VALUES ('s4-a', 's4-u', 's4-t-open',
      's4-m', 'att/2023/11/00000000-0000-7000-8000-0000000000b4', 'image/png', 3, 1, 1, NULL,
      ${T}, ${T})`)

    const existing = new Set(
      (
        await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`.execute(db)
      ).rows.map((r) => r.name),
    )
    const specs = BACKUP_TABLES.filter((s) => existing.has(s.name))
    const backupId = '0190b000-0000-7000-8000-0000000000b4'
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      backupId,
      appVersion: '0.0.0-old',
      schemaVersion: 4,
      schemaMigration: SCHEMA4_MIGRATION,
      createdAt: T + 100,
      asOf: T + 100,
      source: { dialect: 'sqlite', runtime: 'node' },
      tables: specs.map((s) => s.name),
      includeAttachments: true,
      secretCheck: await secretCheck(appSecret, backupId),
      note: BACKUP_MANIFEST_NOTE,
    }
    const entries: Entry[] = [jsonEntry('manifest.json', manifest)]
    const counts: Record<string, number> = {}
    for (const spec of specs) {
      const page = await readTablePage(db, spec, { after: null, limit: 10_000, asOf: null })
      counts[spec.name] = page.rows.length
      if (page.rows.length === 0) continue
      entries.push({
        name: `tables/${spec.name}/00001.jsonl`,
        data: enc.encode(page.rows.map((r) => `${encodeRow(r)}\n`).join('')),
      })
    }
    entries.push({
      name: 'attachments/att/2023/11/00000000-0000-7000-8000-0000000000b4',
      data: new Uint8Array([1, 2, 3]),
    })
    const summary: BackupSummary = {
      backupId,
      finishedAt: T + 200,
      tables: counts,
      attachments: { count: 1, bytes: 3, missing: [] },
    }
    entries.push(jsonEntry('summary.json', summary))
    const file = join(dir, 'schema4.tar.gz')
    writeArchiveFile(file, entries)
    return { file, manifest }
  } finally {
    await db.destroy()
  }
}
