// Workers-safe table reads for backups: rows come back with database (snake_case) column names.
import { type Kysely, sql } from 'kysely'
import type { Db } from '../db/schema'
import type { TableSpec } from './tables'

/** Kysely without the static schema: tables are addressed by their database names. */
type AnyDb = Kysely<Record<string, Record<string, unknown>>>

/**
 * CamelCasePlugin's result keys back to column names: `_` + lower case before each capital
 * (`sub2apiUserId` -> `sub2api_user_id`).
 */
function toSnake(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
}

export interface TablePage {
  rows: Record<string, unknown>[]
  /** Primary key of the last row when the page is full; null when the table is exhausted. */
  last: unknown[] | null
}

/**
 * One page of `spec`'s rows in primary-key order, after the key `after` (row-value comparison).
 * On `asOf` tables only rows with `created_at <= asOf` are returned.
 */
export async function readTablePage(
  db: Db,
  spec: TableSpec,
  opts: { after: unknown[] | null; limit: number; asOf: number | null },
): Promise<TablePage> {
  if (!Number.isSafeInteger(opts.limit) || opts.limit < 1) {
    throw new Error(`readTablePage: bad limit ${opts.limit}`)
  }
  let q = (db as unknown as AnyDb).selectFrom(spec.name).selectAll()
  if (spec.asOf && opts.asOf !== null) {
    q = q.where(sql<boolean>`${sql.ref('created_at')} <= ${opts.asOf}`)
  }
  if (opts.after !== null) {
    if (opts.after.length !== spec.pk.length) throw new Error('readTablePage: bad cursor')
    const cols = sql.join(spec.pk.map((c) => sql.ref(c)))
    q = q.where(sql<boolean>`(${cols}) > (${sql.join(opts.after)})`)
  }
  for (const c of spec.pk) q = q.orderBy(sql.ref(c))
  const raw = await q.limit(opts.limit).execute()
  const rows = raw.map((r) => {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(r)) out[toSnake(k)] = v
    return out
  })
  const tail = rows.length === opts.limit ? rows[rows.length - 1] : undefined
  return { rows, last: tail ? spec.pk.map((c) => tail[c]) : null }
}

/**
 * One JSONL line: keys sorted, values only safe integers, strings or null (anything else throws,
 * so a schema change that introduces another type cannot slip into archives silently).
 */
export function encodeRow(row: Record<string, unknown>): string {
  const parts: string[] = []
  for (const k of Object.keys(row).sort()) {
    const v = row[k]
    if (
      !(v === null || typeof v === 'string' || (typeof v === 'number' && Number.isSafeInteger(v)))
    ) {
      throw new Error(`encodeRow: column ${k} holds an unsupported ${typeof v} value`)
    }
    parts.push(`${JSON.stringify(k)}:${JSON.stringify(v)}`)
  }
  return `{${parts.join(',')}}`
}

/** The latest applied migration, e.g. `{ version: 6, migration: '0006_backup.sql' }`. */
export async function currentSchema(db: Db): Promise<{ version: number; migration: string }> {
  const r = await sql<{ name: string | null }>`
    SELECT name FROM d1_migrations ORDER BY name DESC LIMIT 1`.execute(db)
  const migration = r.rows[0]?.name ?? ''
  const m = /^(\d{4})_/.exec(migration)
  if (!m) throw new Error(`no applied migration found (${migration || 'none'})`)
  return { version: Number(m[1]), migration }
}
