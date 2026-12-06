import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sql } from 'kysely'
import type { Db } from './schema'

// Bookkeeping table mirrors wrangler's `d1_migrations` (INTEGER id, per ruling R3).
const CREATE_TABLE: Record<'sqlite' | 'postgres', string> = {
  sqlite: `CREATE TABLE IF NOT EXISTS d1_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  postgres: `CREATE TABLE IF NOT EXISTS d1_migrations (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name TEXT UNIQUE,
    applied_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
  )`,
}

/** Split a migration file into statements (files contain no semicolons inside literals). */
function splitStatements(text: string): string[] {
  const noComments = text
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
  return noComments
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
}

export async function migrateNode(
  db: Db,
  dialect: 'sqlite' | 'postgres',
  dir: string,
): Promise<string[]> {
  await sql.raw(CREATE_TABLE[dialect]).execute(db)
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
  const rows = await sql<{ name: string }>`SELECT name FROM d1_migrations`.execute(db)
  const done = new Set(rows.rows.map((r) => r.name))
  const applied: string[] = []
  for (const file of files) {
    if (done.has(file)) continue
    const statements = splitStatements(await readFile(join(dir, file), 'utf8'))
    await db.transaction().execute(async (trx) => {
      for (const s of statements) await sql.raw(s).execute(trx)
      await sql`INSERT INTO d1_migrations (name) VALUES (${file})`.execute(trx)
    })
    applied.push(file)
  }
  return applied
}
