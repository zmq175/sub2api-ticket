// Node-only (better-sqlite3 / pg). Workers code must import createD1Db from './d1' instead.
import BetterSqlite3 from 'better-sqlite3'
import { CamelCasePlugin, Kysely, PostgresDialect, SqliteDialect } from 'kysely'
import pg from 'pg'
import type { Database, Db } from './schema'

export { createD1Db } from './d1'

export function createSqliteDb(path: string): Db {
  const sqlite = new BetterSqlite3(path)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  return new Kysely<Database>({
    dialect: new SqliteDialect({ database: sqlite }),
    plugins: [new CamelCasePlugin()],
  })
}

export function createPostgresDb(url: string, opts: { searchPath?: string } = {}): Db {
  // int8 (bigint) arrives as a string by default; timestamps/counters fit in a double.
  pg.types.setTypeParser(20, Number)
  const pool = new pg.Pool({
    connectionString: url,
    ...(opts.searchPath ? { options: `-c search_path=${opts.searchPath}` } : {}),
  })
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  })
}
