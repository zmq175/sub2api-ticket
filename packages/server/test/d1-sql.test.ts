import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import BetterSqlite3 from 'better-sqlite3'
import { CamelCasePlugin, Kysely, SqliteDialect } from 'kysely'
import { afterAll, describe, expect, test } from 'vitest'
import { canonicalDump } from '../src/backup/canonical'
import { D1_STATEMENT_MAX_BYTES, splitSqlStatements } from '../src/backup/d1-sql'
import { BACKUP_TABLES } from '../src/backup/tables'
import { writeD1Sql } from '../src/cli/d1-sql'
import { migrateNode } from '../src/db/migrate'
import { migrationsDir } from '../src/db/migrations-dir'
import type { Database, Db } from '../src/db/schema'
import { seedOneRowPerTable } from './fixtures/backup-seed'
import { closeAll, freshDb } from './helpers'

afterAll(closeAll)

const T = 1_700_000_000_000
const bytes = (s: string) => Buffer.byteLength(s, 'utf8')
/** 150 KB of text with quotes, newlines and astral characters. */
const BIG = `it's\n"big" 🎉 `.repeat(10_000).slice(0, 150_000)
const MEDIUM_A = `a'\n🙂`.repeat(12_000) // ~ 96 KB in UTF-8 together with MEDIUM_B
const MEDIUM_B = 'b'.repeat(50_000)

async function source(): Promise<Db> {
  const db = await freshDb('sqlite')
  await seedOneRowPerTable(db, T)
  // consistent with the seeded ticket number (the file raises the counter to it)
  await db.updateTable('counters').set({ value: 1 }).execute()
  await db
    .insertInto('messages')
    .values({
      id: 'big-m',
      ticketId: 'seed-t',
      authorId: null,
      kind: 'reply',
      body: BIG,
      eventJson: null,
      createdAt: T,
    })
    .execute()
  // two medium values that only together exceed the limit
  await db
    .updateTable('emailOutbox')
    .set({ textBody: MEDIUM_A, htmlBody: MEDIUM_B })
    .where('id', '=', 'seed-eo')
    .execute()
  return db
}

const NOW = 1_700_000_123_456

describe('writeD1Sql', () => {
  test('statement layout, size limit, appends, and an exact replay', async () => {
    const db = await source()
    const out = join(mkdtempSync(join(tmpdir(), 'st-d1sql-')), 'restore.sql')
    const { statements } = await writeD1Sql(db, out, NOW)
    const text = readFileSync(out, 'utf8')
    const stmts = splitSqlStatements(text)
    expect(stmts).toHaveLength(statements)

    expect(stmts[0]).toBe('PRAGMA defer_foreign_keys = true')
    for (const s of stmts) expect(bytes(`${s};`)).toBeLessThanOrEqual(D1_STATEMENT_MAX_BYTES)
    const firstInsert = stmts.findIndex((s) => s.startsWith('INSERT'))
    const lastDelete = stmts.findLastIndex((s) => s.startsWith('DELETE'))
    expect(lastDelete).toBeLessThan(firstInsert)
    const deleted = stmts.filter((s) => s.startsWith('DELETE')).map((s) => /"(\w+)"/.exec(s)?.[1])
    expect(deleted).toEqual([
      'ticket_presence',
      'rate_limits',
      ...BACKUP_TABLES.map((t) => t.name).reverse(),
    ])
    expect(stmts.at(-2)).toMatch(/^UPDATE "counters"/)
    // the backup jobs under way at the restore fail (a later step would mix both states)
    expect(stmts.at(-1)).toBe(
      `UPDATE "backups" SET "status" = 'failed', "error_code" = 'STEP_FAILED', "error" = 'superseded by restore', "finished_at" = ${NOW}, "step_started_at" = NULL, "lease_until" = NULL, "updated_at" = ${NOW} WHERE "status" IN ('queued', 'running')`,
    )

    // the 150 KB value: one INSERT with '' plus at least two appends
    const big = stmts.filter((s) => s.includes(`"id" = 'big-m'`) && s.includes('||'))
    expect(big.length).toBeGreaterThanOrEqual(2)
    for (const s of big) expect(bytes(s)).toBeLessThanOrEqual(60_000 + 200)
    // the two medium values: the INSERT alone would exceed the limit
    expect(stmts.some((s) => s.includes(`"id" = 'seed-eo'`) && s.includes('||'))).toBe(true)

    // replay statement by statement into a freshly migrated database (as D1 runs the file)
    const raw = new BetterSqlite3(':memory:')
    const replay = new Kysely<Database>({
      dialect: new SqliteDialect({ database: raw }),
      plugins: [new CamelCasePlugin()],
    })
    try {
      await migrateNode(replay, 'sqlite', migrationsDir('sqlite'))
      raw.exec(`INSERT INTO backups (id, status, trigger, created_at, app_version, state_json,
        slice_rows, lease_until, updated_at) VALUES ('j-run', 'running', 'manual', 1, '0.0.0',
        'null', 2000, 2, 1), ('j-done', 'done', 'manual', 1, '0.0.0', 'null', 2000, NULL, 1)`)
      raw.pragma('foreign_keys = ON')
      raw.exec('BEGIN')
      for (const s of stmts) raw.exec(s)
      raw.exec('COMMIT')
      expect(await canonicalDump(replay)).toEqual(await canonicalDump(db))
      expect(
        raw.prepare('SELECT id, status, error, finished_at AS f FROM backups ORDER BY id').all(),
      ).toEqual([
        { id: 'j-done', status: 'done', error: null, f: null },
        { id: 'j-run', status: 'failed', error: 'superseded by restore', f: NOW },
      ])
      const m = raw.prepare(`SELECT body FROM messages WHERE id = 'big-m'`).get() as {
        body: string
      }
      expect(m.body).toBe(BIG)
      const eo = raw
        .prepare(`SELECT text_body AS a, html_body AS b FROM email_outbox WHERE id = 'seed-eo'`)
        .get() as { a: string; b: string }
      expect(eo).toEqual({ a: MEDIUM_A, b: MEDIUM_B })
    } finally {
      await replay.destroy()
    }
  })

  test('quotes, newlines and emoji survive; NULL and integers are literal', async () => {
    const db = await freshDb('sqlite')
    await seedOneRowPerTable(db, T)
    await db.updateTable('users').set({ username: `O'Brien\n🎉 ''`, locale: null }).execute()
    const out = join(mkdtempSync(join(tmpdir(), 'st-d1sql-')), 'restore.sql')
    await writeD1Sql(db, out)
    const users = splitSqlStatements(readFileSync(out, 'utf8')).find((s) =>
      s.startsWith('INSERT INTO "users"'),
    )
    expect(users).toContain(`'O''Brien\n🎉 '''''`)
    expect(users).toContain('NULL')
    expect(users).toContain('4242')
  })
})

describe('splitSqlStatements', () => {
  test('splits on semicolons outside quotes and skips comments', () => {
    expect(
      splitSqlStatements(
        `-- c;\nPRAGMA x;\nINSERT INTO "a;b" VALUES('x;''y', "q");  \n/* ; */ SELECT 1;\n`,
      ),
    ).toEqual([`PRAGMA x`, `INSERT INTO "a;b" VALUES('x;''y', "q")`, 'SELECT 1'])
  })
})
