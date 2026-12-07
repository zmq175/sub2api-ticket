// Node-only (better-sqlite3 / pg). Workers code must import createD1Db from './d1' instead.
import BetterSqlite3 from 'better-sqlite3'
import { CamelCasePlugin, Kysely, PostgresDialect, SqliteDialect } from 'kysely'
import pg from 'pg'
import type { Database, Db } from './schema'

export { createD1Db } from './d1'

// int8 (bigint) arrives as a string by default; timestamps/counters fit in a double.
pg.types.setTypeParser(20, Number)

export function createSqliteDb(path: string): Db {
  const sqlite = new BetterSqlite3(path)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  return new Kysely<Database>({
    dialect: new SqliteDialect({ database: sqlite }),
    plugins: [new CamelCasePlugin()],
  })
}

export interface PostgresOptions {
  searchPath?: string
  /** Max pooled connections; defaults to pg's own default (10). Tests set a small cap. */
  max?: number
  /**
   * Called when an idle pooled client errors (e.g. the server closed the connection). Without a
   * listener, pg.Pool re-emits it as an unhandled 'error' event and the Node process exits.
   */
  onError?: (err: Error) => void
}

export function createPgPool(url: string, opts: PostgresOptions = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    ...(opts.max ? { max: opts.max } : {}),
    ...(opts.searchPath ? { options: `-c search_path=${opts.searchPath}` } : {}),
  })
  // The broken client is already removed from the pool; the next query opens a fresh one.
  const onError =
    opts.onError ??
    ((err: Error) =>
      console.error(
        JSON.stringify({ level: 'error', msg: 'pg pool error', data: { message: err.message } }),
      ))
  pool.on('error', (err) => onError(err))
  return pool
}

export function createPostgresDb(url: string, opts: PostgresOptions = {}): Db {
  return new Kysely<Database>({
    dialect: new PostgresDialect({ pool: createPgPool(url, opts) }),
    plugins: [new CamelCasePlugin()],
  })
}
