// Node only (node:fs, node:zlib, better-sqlite3). `sub2api-ticket restore`:
// 1. read the manifest alone: format, version, tables, APP_SECRET check;
// 2. read the whole archive once more, writing nothing: entry-name whitelist, every row's columns
//    and value types, row counts against summary.json, gzip CRCs (zlib). Every later pass (import,
//    attachments) re-opens the file and runs the same checks again, so a file swapped between
//    passes cannot slip anything past them;
// 3. target: migrate, refuse a non-empty one without --force;
// 4. staging SQLite in --tmp-dir: migrate up to the backup's schema, import (orphan repair,
//    --drop-secrets), migrate the rest of the way, fix the ticket counter, raise the email-link
//    generation (revokes links issued after the backup);
// 5. target, in one transaction: fail the queued and running backup jobs ("superseded by
//    restore"), empty every exported table (seed rows included), copy staging over page by page;
//    or write a D1 SQL file instead (which does the same);
// 6. attachment objects to storage; 7. the staging directory is always removed.
import { timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import {
  ATTACHMENT_MAX_BYTES_CEILING,
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BackupManifest,
  BackupSummary,
  RESTORE_EXIT_CODES,
  type RestoreReport,
} from '@sub2api-ticket/shared'
import BetterSqlite3 from 'better-sqlite3'
import { CamelCasePlugin, type CompiledQuery, Kysely, SqliteDialect, sql } from 'kysely'
import { SUPERSEDED_BY_RESTORE } from '../backup/job'
import { readTablePage } from '../backup/rows'
import { secretCheck } from '../backup/secret-check'
import { BACKUP_TABLES, type TableSpec } from '../backup/tables'
import { parseTar } from '../backup/tar'
import { atomic } from '../db/atomic'
import { migrateNode, migrationFiles } from '../db/migrate'
import { migrationsDir } from '../db/migrations-dir'
import type { Database, Db } from '../db/schema'
import { linkGenerationOf, nextLinkGeneration } from '../domain/links'
import { LINKS_KEY } from '../domain/settings-keys'
import { type BlobStore, isAttachmentKey } from '../storage/types'
import { writeD1Sql } from './d1-sql'
import { type CliEnv, openCliDb, openCliStorage, UsageError } from './env'

export type RestoreErrorCode =
  | 'TARGET_NOT_EMPTY'
  | 'BACKUP_INCOMPATIBLE'
  | 'BACKUP_CORRUPT'
  | 'SECRET_MISMATCH'
  | 'STORAGE_FAILED'

export class RestoreError extends Error {
  readonly exitCode: number
  constructor(
    readonly code: RestoreErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'RestoreError'
    this.exitCode = RESTORE_EXIT_CODES[code]
  }
}

export interface RestoreOptions {
  file: string
  env: CliEnv
  force: boolean
  dropSecrets: boolean
  skipAttachments: boolean
  /** Validate (and import into a throwaway staging database) only. */
  check: boolean
  /** Write a D1 SQL file instead of a target database. */
  toD1Sql?: string
  /** Where the staging database lives (default: the OS temporary directory). */
  tmpDir?: string
  /** Progress and warnings (the command line sends them to stderr). */
  log: (msg: string) => void
  /** Target database; opened from env DB_DRIVER when omitted. Not used by check / toD1Sql. */
  target?: { db: Db; dialect: 'sqlite' | 'postgres' }
  /** Attachment store; opened from env STORAGE_* when omitted; null for none. */
  storage?: BlobStore | null
}

/** A single tar entry larger than this is refused (segments are ≤ 8 MiB; attachments ≤ 25 MiB). */
export const RESTORE_MAX_ENTRY_BYTES = Math.max(32 * 1024 * 1024, ATTACHMENT_MAX_BYTES_CEILING)
/** Rows per insert batch (staging and target). */
const BATCH_ROWS = 500
/** Not exported, but emptied on restore: they reference users and tickets or are per-instance. */
const EXTRA_CLEARED = ['ticket_presence', 'rate_limits'] as const

const TABLE_ENTRY = /^tables\/([a-z_]+)\/(\d{5})\.jsonl$/
const ATTACHMENT_PREFIX = 'attachments/'
const SPECS = new Map(BACKUP_TABLES.map((s) => [s.name, s]))
/** Tables whose primary keys other tables reference (all single-column). */
const PARENT_TABLES = new Set(BACKUP_TABLES.flatMap((s) => s.parents.map((p) => p.table)))

type AnyDb = Kysely<Record<string, Record<string, unknown>>>
type Row = Record<string, unknown>
type Entry = { name: string; data: Uint8Array }

const corrupt = (message: string, cause?: unknown) =>
  new RestoreError('BACKUP_CORRUPT', `The backup is damaged or not valid: ${message}`, { cause })

const errMessage = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Entries of the whole (multi-member) archive, streamed: zlib verifies every member's CRC. */
async function* archiveEntries(file: string): AsyncGenerator<Entry> {
  const gunzip = createGunzip()
  // A read error destroys `gunzip`, which surfaces in the iteration below.
  pipeline(createReadStream(file), gunzip).catch(() => {})
  try {
    yield* parseTar(gunzip as AsyncIterable<Uint8Array>, { maxEntryBytes: RESTORE_MAX_ENTRY_BYTES })
  } finally {
    gunzip.destroy()
  }
}

/**
 * Runs `f` over the archive's entries. A failure to read the archive (gzip, tar, I/O) becomes
 * BACKUP_CORRUPT; errors thrown by `f` pass through unchanged.
 */
async function eachEntry(file: string, f: (e: Entry, index: number) => Promise<void> | void) {
  const it = archiveEntries(file)
  let i = 0
  try {
    for (;;) {
      let r: IteratorResult<Entry>
      try {
        r = await it.next()
      } catch (e) {
        throw corrupt(errMessage(e), e)
      }
      if (r.done) return
      await f(r.value, i++)
    }
  } finally {
    await it.return(undefined)
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function parseJson(e: Entry): unknown {
  try {
    return JSON.parse(decoder.decode(e.data))
  } catch (err) {
    throw corrupt(`${e.name} is not valid JSON`, err)
  }
}

/** JSONL rows of a table entry: objects only, every line terminated by `\n`. */
function parseRows(e: Entry): Row[] {
  let text: string
  try {
    text = decoder.decode(e.data)
  } catch (err) {
    throw corrupt(`${e.name} is not UTF-8`, err)
  }
  if (text === '') return []
  if (!text.endsWith('\n')) throw corrupt(`${e.name} does not end with a newline`)
  const lines = text.slice(0, -1).split('\n')
  return lines.map((line, n) => {
    let v: unknown
    try {
      v = JSON.parse(line)
    } catch (err) {
      throw corrupt(`${e.name} line ${n + 1} is not valid JSON`, err)
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw corrupt(`${e.name} line ${n + 1} is not an object`)
    }
    return v as Row
  })
}

// ---------------------------------------------------------------- step 1: manifest

interface LatestSchema {
  files: string[]
  version: number
}

async function latestSchema(): Promise<LatestSchema> {
  const files = await migrationFiles(migrationsDir('sqlite'))
  const last = files.at(-1) ?? ''
  return { files, version: Number(/^(\d{4})_/.exec(last)?.[1] ?? 0) }
}

function checkManifest(raw: unknown, latest: LatestSchema): BackupManifest {
  const obj = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (obj.format !== BACKUP_FORMAT) throw corrupt('this is not a sub2api-ticket backup')
  if (typeof obj.formatVersion === 'number' && obj.formatVersion > BACKUP_FORMAT_VERSION) {
    throw new RestoreError(
      'BACKUP_INCOMPATIBLE',
      `The backup uses archive format ${obj.formatVersion}; this release reads format ${BACKUP_FORMAT_VERSION}. Restore it with a newer release.`,
    )
  }
  const r = BackupManifest.safeParse(raw)
  if (!r.success) throw corrupt(`manifest.json: ${r.error.issues[0]?.message ?? 'invalid'}`)
  const m = r.data
  if (m.formatVersion !== BACKUP_FORMAT_VERSION) throw corrupt('unknown formatVersion')
  if (m.schemaVersion > latest.version) {
    throw new RestoreError(
      'BACKUP_INCOMPATIBLE',
      `The backup was made by a newer release (schema ${m.schemaVersion}, ${m.schemaMigration}); this release knows schema ${latest.version}. Restore it with that release or a newer one.`,
    )
  }
  if (
    Number(m.schemaMigration.slice(0, 4)) !== m.schemaVersion ||
    !latest.files.includes(m.schemaMigration)
  ) {
    throw corrupt(`unknown schema migration ${m.schemaMigration}`)
  }
  // A subset of BACKUP_TABLES, in its order (parents before children), without repeats.
  let at = -1
  for (const t of m.tables) {
    const i = BACKUP_TABLES.findIndex((s) => s.name === t)
    if (i < 0) throw corrupt(`manifest.tables lists ${t}, which backups never contain`)
    if (i <= at) throw corrupt('manifest.tables is out of order')
    at = i
  }
  return m
}

async function readManifest(
  file: string,
  latest: LatestSchema,
): Promise<{ manifest: BackupManifest; bytes: Uint8Array }> {
  let first: Entry | undefined
  try {
    for await (const e of archiveEntries(file)) {
      first = e
      break
    }
  } catch (e) {
    throw corrupt(errMessage(e), e)
  }
  if (first?.name !== 'manifest.json') throw corrupt('manifest.json is not the first entry')
  return { manifest: checkManifest(parseJson(first), latest), bytes: first.data }
}

/** Whether the secrets sealed in settings can be kept; throws SECRET_MISMATCH when not allowed. */
async function checkSecret(m: BackupManifest, appSecret: string, dropSecrets: boolean) {
  if (dropSecrets) return
  if (m.secretCheck === null) {
    throw new RestoreError(
      'SECRET_MISMATCH',
      'The backup cannot confirm which APP_SECRET it was made with (secretCheck is null). Restore with --drop-secrets and enter the email, Turnstile and user-context secrets again.',
    )
  }
  const expected = Buffer.from(await secretCheck(appSecret, m.backupId), 'base64url')
  const got = Buffer.from(m.secretCheck, 'base64url')
  if (got.byteLength !== expected.byteLength || !timingSafeEqual(got, expected)) {
    throw new RestoreError(
      'SECRET_MISMATCH',
      'APP_SECRET differs from the one the backup was made with. Set the APP_SECRET of the backed-up installation, or restore with --drop-secrets and enter the email, Turnstile and user-context secrets again.',
    )
  }
}

// ---------------------------------------------------------------- step 2: full validation

type ColumnKind = 'int' | 'text' | 'any'

/** Column names and value kinds of every table at `migration`, from a throwaway in-memory DB. */
async function columnsAt(migration: string): Promise<Map<string, Map<string, ColumnKind>>> {
  const db = openSqlite(':memory:')
  try {
    await migrateNode(db, 'sqlite', migrationsDir('sqlite'), { until: migration })
    const out = new Map<string, Map<string, ColumnKind>>()
    for (const spec of BACKUP_TABLES) {
      const cols = await sql<{ name: string; type: string }>`
        SELECT name, type FROM pragma_table_info(${spec.name})`.execute(db)
      if (cols.rows.length === 0) continue
      const m = new Map<string, ColumnKind>()
      for (const c of cols.rows) {
        const t = c.type.toUpperCase()
        m.set(c.name, t.includes('INT') ? 'int' : t.includes('TEXT') ? 'text' : 'any')
      }
      out.set(spec.name, m)
    }
    return out
  } finally {
    await db.destroy()
  }
}

interface Validated {
  summary: BackupSummary
  /** Storage keys of the attachment entries. */
  attachmentKeys: Set<string>
}

/** What a pass does with the entries once they passed every check. */
interface WalkHandlers {
  rows?: (spec: TableSpec, rows: Row[]) => Promise<void>
  attachment?: (key: string, data: Uint8Array) => Promise<void>
}

/** The checked-once facts every pass compares against. */
interface ArchiveRules {
  manifest: BackupManifest
  /** manifest.json as read in step 1: a later pass must see the same bytes. */
  manifestBytes: Uint8Array
  columns: Map<string, Map<string, ColumnKind>>
}

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength && Buffer.from(a).equals(Buffer.from(b))

/**
 * One full read of the archive with every check (whitelist, order, columns, value types, primary
 * keys, attachment keys, counts against summary.json). Handlers only ever see entries that passed;
 * every pass runs this, so a file replaced between passes is held to the same rules.
 */
async function walkArchive(
  file: string,
  r: ArchiveRules,
  h: WalkHandlers = {},
): Promise<Validated> {
  const { manifest: m, columns } = r
  const counts = new Map<string, number>(m.tables.map((t) => [t, 0]))
  for (const t of m.tables) {
    if (!columns.has(t)) throw corrupt(`table ${t} does not exist in schema ${m.schemaMigration}`)
  }
  const rowKeys = new Set<string>()
  const attachmentKeys = new Set<string>()
  let summary: BackupSummary | null = null
  let table = -1
  let part = 0

  await eachEntry(file, async (e, i) => {
    if (summary) throw corrupt(`${e.name} follows summary.json`)
    if (i === 0) {
      if (e.name !== 'manifest.json') throw corrupt('manifest.json is not the first entry')
      if (!sameBytes(e.data, r.manifestBytes)) throw corrupt('the file changed while restoring')
      return
    }
    if (e.name === 'summary.json') {
      const r = BackupSummary.safeParse(parseJson(e))
      if (!r.success) throw corrupt(`summary.json: ${r.error.issues[0]?.message ?? 'invalid'}`)
      summary = r.data
      return
    }
    const t = TABLE_ENTRY.exec(e.name)
    if (t) {
      const name = t[1] as string
      const ti = m.tables.indexOf(name)
      if (ti < 0) throw corrupt(`unexpected entry ${e.name}`)
      if (attachmentKeys.size > 0) throw corrupt(`${e.name} follows the attachments`)
      const n = Number(t[2])
      if (ti !== table) {
        if (ti < table || n !== 1) throw corrupt(`${e.name} is out of order`)
        table = ti
      } else if (n !== part + 1) {
        throw corrupt(`${e.name} is out of order`)
      }
      part = n
      const cols = columns.get(name) as Map<string, ColumnKind>
      const rows = parseRows(e)
      for (const row of rows) {
        for (const [k, v] of Object.entries(row)) {
          const kind = cols.get(k)
          if (!kind) throw corrupt(`${e.name} has a column ${k} that ${name} does not have`)
          const ok =
            v === null ||
            (kind !== 'text' && typeof v === 'number' && Number.isSafeInteger(v)) ||
            (kind !== 'int' && typeof v === 'string')
          if (!ok) throw corrupt(`${e.name} has a bad value in column ${k}`)
        }
        const spec = SPECS.get(name) as TableSpec
        if (spec.pk.some((k) => row[k] === undefined || row[k] === null)) {
          throw corrupt(`${e.name} has a row without its primary key`)
        }
        if (name === 'attachments') {
          // Restored rows are trusted by attachment code paths: never a backup segment or probe.
          const key = row.storage_key
          if (typeof key !== 'string' || !isAttachmentKey(key)) {
            throw corrupt(`${e.name} has an attachment row with an invalid storage key`)
          }
          rowKeys.add(key)
        }
        counts.set(name, (counts.get(name) ?? 0) + 1)
      }
      if (h.rows) await h.rows(SPECS.get(name) as TableSpec, rows)
      return
    }
    if (e.name.startsWith(ATTACHMENT_PREFIX)) {
      const key = e.name.slice(ATTACHMENT_PREFIX.length)
      if (!isAttachmentKey(key)) throw corrupt(`unexpected entry ${e.name}`)
      if (!m.includeAttachments) throw corrupt(`${e.name} in a backup without attachments`)
      if (!rowKeys.has(key)) throw corrupt(`${e.name} has no attachment row`)
      if (attachmentKeys.has(key)) throw corrupt(`${e.name} appears twice`)
      attachmentKeys.add(key)
      if (h.attachment) await h.attachment(key, e.data)
      return
    }
    throw corrupt(`unexpected entry ${e.name}`)
  })

  const s = summary as BackupSummary | null
  if (!s) throw corrupt('summary.json is missing (the archive is incomplete)')
  if (s.backupId !== m.backupId) throw corrupt('summary.json belongs to another backup')
  for (const [t, n] of counts) {
    if (s.tables[t] !== n) throw corrupt(`${t} has ${n} rows; summary.json says ${s.tables[t]}`)
  }
  for (const t of Object.keys(s.tables)) {
    if (!counts.has(t)) throw corrupt(`summary.json counts ${t}, which the manifest does not list`)
  }
  if (s.attachments.count !== attachmentKeys.size) {
    throw corrupt(`${attachmentKeys.size} attachments; summary.json says ${s.attachments.count}`)
  }
  return { summary: s, attachmentKeys }
}

// ---------------------------------------------------------------- staging

/** SQLite tuned for a throwaway database; foreign keys on, so repairs are verified. */
function openSqlite(path: string): Db {
  const raw = new BetterSqlite3(path)
  raw.pragma('journal_mode = MEMORY')
  raw.pragma('synchronous = OFF')
  raw.pragma('foreign_keys = ON')
  return new Kysely<Database>({
    dialect: new SqliteDialect({ database: raw }),
    plugins: [new CamelCasePlugin()],
  })
}

/**
 * INSERTs of `rows` into `table`: consecutive rows with the same columns share a statement, at most
 * floor(100 / columns) rows each (D1's bound-parameter limit, kept everywhere).
 */
function insertQueries(db: Db, table: string, rows: Row[]): CompiledQuery[] {
  const out: CompiledQuery[] = []
  let i = 0
  while (i < rows.length) {
    const cols = Object.keys(rows[i] as Row).sort()
    const sig = cols.join(',')
    const per = Math.max(1, Math.floor(100 / Math.max(1, cols.length)))
    const group: Row[] = []
    while (
      i < rows.length &&
      group.length < per &&
      Object.keys(rows[i] as Row)
        .sort()
        .join(',') === sig
    ) {
      group.push(rows[i] as Row)
      i++
    }
    out.push(
      (db as unknown as AnyDb)
        .insertInto(table)
        .values(group as Record<string, unknown>[])
        .compile(),
    )
  }
  return out
}

/** Sealed values to null; email, Turnstile and user context switched off. */
function dropSecretsFrom(key: string, valueJson: string): string {
  let v: unknown
  try {
    v = JSON.parse(valueJson)
  } catch {
    return valueJson
  }
  const strip = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(strip)
    if (typeof x !== 'object' || x === null) return x
    const o: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(x)) o[k] = k.endsWith('Sealed') ? null : strip(val)
    return o
  }
  const out = strip(v) as Record<string, unknown> | null
  if (out && typeof out === 'object' && !Array.isArray(out)) {
    if (key === 'email' || key === 'user_context') out.enabled = false
    if (key === 'limits' && typeof out.turnstile === 'object' && out.turnstile !== null) {
      ;(out.turnstile as Record<string, unknown>).enabled = false
    }
  }
  return JSON.stringify(out)
}

interface TableTally {
  rows: number
  dropped: number
  nulled: number
}

const isSqliteError = (e: unknown) =>
  typeof (e as { code?: unknown })?.code === 'string' &&
  ((e as { code: string }).code.startsWith('SQLITE_') ||
    (e as { name?: string }).name === 'SqliteError')

/** Second read of the archive: rows into staging with orphan repair, in batches of BATCH_ROWS. */
async function importRows(
  file: string,
  rules: ArchiveRules,
  staging: Db,
  dropSecrets: boolean,
): Promise<Map<string, TableTally>> {
  const m = rules.manifest
  const tally = new Map<string, TableTally>(
    m.tables.map((t) => [t, { rows: 0, dropped: 0, nulled: 0 }]),
  )
  // Primary keys present in staging, per referenced table (absent from the backup: empty).
  const present = new Map<string, Set<unknown>>([...PARENT_TABLES].map((t) => [t, new Set()]))

  const insert = async (spec: TableSpec, rows: Row[]) => {
    const t = tally.get(spec.name) as TableTally
    const keep: Row[] = []
    for (const row of rows) {
      let drop = false
      let nulled = false
      for (const rule of spec.parents) {
        const v = row[rule.column]
        if (v === null || v === undefined) continue
        if (present.get(rule.table)?.has(v)) continue
        if (rule.onMissing === 'drop') {
          drop = true
          break
        }
        row[rule.column] = null
        nulled = true
      }
      if (drop) {
        t.dropped++
        continue
      }
      if (nulled) t.nulled++
      if (spec.name === 'settings' && dropSecrets && typeof row.value_json === 'string') {
        row.value_json = dropSecretsFrom(String(row.key), row.value_json)
      }
      if (PARENT_TABLES.has(spec.name)) present.get(spec.name)?.add(row[spec.pk[0] as string])
      keep.push(row)
    }
    for (let i = 0; i < keep.length; i += BATCH_ROWS) {
      await atomic(
        staging,
        'sqlite',
        insertQueries(staging, spec.name, keep.slice(i, i + BATCH_ROWS)),
      )
    }
    t.rows += keep.length
  }

  try {
    await walkArchive(file, rules, {
      rows: async (spec, rows) => {
        for (let i = 0; i < rows.length; i += BATCH_ROWS) {
          await insert(spec, rows.slice(i, i + BATCH_ROWS))
        }
      },
    })
  } catch (e) {
    if (isSqliteError(e)) throw corrupt(`rows do not fit the schema: ${errMessage(e)}`, e)
    throw e
  }
  return tally
}

/** `counters.ticket_number = max(value, max(tickets.number))`, creating the row if needed. */
async function fixTicketCounter(db: Db): Promise<void> {
  await sql`INSERT INTO counters (name, value) VALUES ('ticket_number', 0)
    ON CONFLICT (name) DO NOTHING`.execute(db)
  await sql`UPDATE counters SET value = MAX(value, COALESCE((SELECT MAX(number) FROM tickets), 0))
    WHERE name = 'ticket_number'`.execute(db)
}

/**
 * Ruling T6-3: a restored `links` row is older than links issued (and maybe revoked) since the
 * backup, which would verify again. Store a new generation from `nextLinkGeneration` (the same rule
 * as an admin's "revoke links": max(restored + 1, now); now + REPAIR_MARGIN_MS when the restored
 * row is unreadable) with a fresh nonce, so every outstanding mail code, link session and signed
 * attachment URL stops verifying. Runs on staging, so both the target copy and the D1 SQL file
 * (computed at export time) carry it.
 */
async function bumpLinkGeneration(db: Db, now: number): Promise<number> {
  const row = await db
    .selectFrom('settings')
    .select('valueJson')
    .where('key', '=', LINKS_KEY)
    .executeTakeFirst()
  let stored: unknown
  try {
    stored = row ? JSON.parse(row.valueJson) : undefined
  } catch {
    // Unknown, not 0: linkGenerationOf(null) is null and takes the repair margin.
    stored = null
  }
  const generation = nextLinkGeneration(linkGenerationOf(stored), now)
  // Exactly the shape revokeLinks writes; nothing of the restored row is kept.
  const valueJson = JSON.stringify({ generation, nonce: crypto.randomUUID() })
  await db
    .insertInto('settings')
    .values({ key: LINKS_KEY, valueJson, updatedAt: now })
    .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt: now }))
    .execute()
  return generation
}

/**
 * Indexes per table that a restore empties or fills (primary-key autoindexes and partial indexes
 * included), in the newest schema: on D1 each written row also writes one row per index, so
 * scripts/cloudflare/restore.sh estimates an import's rows written from these.
 */
async function indexCounts(db: Db): Promise<Record<string, number>> {
  const r = await sql<{ tbl: string; n: number }>`
    SELECT tbl_name AS tbl, count(*) AS n FROM sqlite_master WHERE type = 'index'
    GROUP BY tbl_name`.execute(db)
  const found = new Map(r.rows.map((x) => [x.tbl, Number(x.n)]))
  const out: Record<string, number> = {}
  for (const t of [...BACKUP_TABLES.map((s) => s.name), ...EXTRA_CLEARED]) {
    out[t] = found.get(t) ?? 0
  }
  return out
}

// ---------------------------------------------------------------- target

async function targetRowCount(db: Db): Promise<number> {
  const r = await sql<{ n: number | string }>`
    SELECT (SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM tickets) AS n`.execute(db)
  return Number(r.rows[0]?.n ?? 0)
}

/**
 * Replaces the target's data with staging's in ONE transaction (ruling T4-1): an error or crash
 * anywhere in the copy leaves the target exactly as it was. Pages are still streamed from staging
 * (BATCH_ROWS rows at a time), so memory stays bounded however large the database is.
 */
async function replaceTarget(
  staging: Db,
  target: { db: Db; dialect: 'sqlite' | 'postgres' },
  log: (m: string) => void,
  now: number,
): Promise<void> {
  // Seed rows of the target's migrations (ticket counter, default category) go as well.
  const clear = [...EXTRA_CLEARED, ...[...BACKUP_TABLES].reverse().map((s) => s.name)]
  await target.db.transaction().execute(async (trx) => {
    // A backup still under way would mix pre- and post-restore rows: it fails instead.
    const superseded = await trx
      .updateTable('backups')
      .set({
        status: 'failed',
        errorCode: 'STEP_FAILED',
        error: SUPERSEDED_BY_RESTORE,
        finishedAt: now,
        stepStartedAt: null,
        leaseUntil: null,
        updatedAt: now,
      })
      .where('status', 'in', ['queued', 'running'])
      .executeTakeFirst()
    const n = Number(superseded.numUpdatedRows ?? 0)
    if (n > 0) log(`a backup under way was stopped (${SUPERSEDED_BY_RESTORE})`)
    for (const t of clear) await sql`DELETE FROM ${sql.table(t)}`.execute(trx)
    for (const spec of BACKUP_TABLES) {
      let after: unknown[] | null = null
      let n = 0
      do {
        const page = await readTablePage(staging, spec, { after, limit: BATCH_ROWS, asOf: null })
        for (const q of insertQueries(trx, spec.name, page.rows)) await trx.executeQuery(q)
        n += page.rows.length
        after = page.last
      } while (after !== null)
      if (n > 0) log(`copied ${spec.name}: ${n} rows`)
    }
  })
}

// ---------------------------------------------------------------- attachments

async function restoreAttachments(
  file: string,
  rules: ArchiveRules,
  staging: Db,
  storage: BlobStore,
  log: (m: string) => void,
): Promise<number> {
  let restored = 0
  await walkArchive(file, rules, {
    attachment: async (key, data) => {
      const row = await staging
        .selectFrom('attachments')
        .select('mime')
        .where('storageKey', '=', key)
        .executeTakeFirst()
      // Its row was dropped by the orphan repair: the object would be unreachable.
      if (!row) return
      try {
        await storage.put(key, data, row.mime)
      } catch (err) {
        throw new RestoreError(
          'STORAGE_FAILED',
          `Could not write attachment ${key}: ${errMessage(err)}`,
          { cause: err },
        )
      }
      restored++
      if (restored % 100 === 0) log(`restored ${restored} attachments`)
    },
  })
  return restored
}

// ---------------------------------------------------------------- entry point

export async function restoreArchive(o: RestoreOptions): Promise<RestoreReport> {
  const { log } = o
  try {
    const s = await stat(o.file)
    if (!s.isFile()) throw new Error('not a file')
  } catch (e) {
    throw new Error(`Cannot read ${o.file}: ${errMessage(e)}`)
  }
  const latest = await latestSchema()

  // 1. manifest and secret
  log('checking the manifest')
  const { manifest, bytes: manifestBytes } = await readManifest(o.file, latest)
  await checkSecret(manifest, o.env.APP_SECRET, o.dropSecrets)

  // 2. the whole archive, before anything is written
  log('checking every entry of the archive')
  const rules: ArchiveRules = {
    manifest,
    manifestBytes,
    columns: await columnsAt(manifest.schemaMigration),
  }
  const { attachmentKeys } = await walkArchive(o.file, rules)

  const writesDb = !o.check && o.toD1Sql === undefined
  const storage =
    o.check || o.skipAttachments
      ? null
      : o.storage === undefined
        ? openCliStorage(o.env)
        : o.storage
  // Never drop attachments silently: refused before anything is written.
  if (attachmentKeys.size > 0 && !o.check && !o.skipAttachments && !storage) {
    throw new UsageError(
      `The backup holds ${attachmentKeys.size} attachments, but STORAGE_DRIVER is not set, so they would not be restored. Set STORAGE_DRIVER (local with STORAGE_DIR, or s3 with S3_*; R2 through its S3 API) to restore them, or add --skip-attachments to restore without them.`,
    )
  }
  const ownsTarget = writesDb && !o.target
  let target = writesDb ? (o.target ?? null) : null
  let stagingDir: string | null = null
  let staging: Db | null = null
  try {
    // 3. target
    if (writesDb) {
      target ??= openCliDb(o.env)
      await migrateNode(target.db, target.dialect, migrationsDir(target.dialect))
      if (!o.force && (await targetRowCount(target.db)) > 0) {
        throw new RestoreError(
          'TARGET_NOT_EMPTY',
          'The target database already has users or tickets. Restore into an empty database, or add --force to replace all of its data.',
        )
      }
    }
    if (attachmentKeys.size > 0 && !o.check) {
      if (o.skipAttachments) {
        log(`--skip-attachments: ${attachmentKeys.size} attachments are not restored`)
      } else if (storage) {
        try {
          await storage.check()
        } catch (err) {
          throw new RestoreError(
            'STORAGE_FAILED',
            `The attachment storage is not usable: ${errMessage(err)}`,
            { cause: err },
          )
        }
      }
    }

    // 4. staging
    if (o.tmpDir !== undefined) await mkdir(o.tmpDir, { recursive: true })
    stagingDir = await mkdtemp(join(o.tmpDir ?? tmpdir(), 'sub2api-ticket-restore-'))
    staging = openSqlite(join(stagingDir, 'staging.db'))
    const dir = migrationsDir('sqlite')
    await migrateNode(staging, 'sqlite', dir, { until: manifest.schemaMigration })
    for (const t of [...manifest.tables].reverse()) {
      await sql`DELETE FROM ${sql.table(t)}`.execute(staging)
    }
    log('importing rows into the staging database')
    const tally = await importRows(o.file, rules, staging, o.dropSecrets)
    const applied = await migrateNode(staging, 'sqlite', dir)
    if (applied.length > 0) log(`migrated the backup forward: ${applied.join(', ')}`)
    await fixTicketCounter(staging)
    const now = Date.now()
    const generation = await bumpLinkGeneration(staging, now)
    if (!o.check)
      log(`email links issued before the restore are revoked (generation ${generation})`)

    // 5. target data
    if (target) {
      log('replacing the data of the target database')
      await replaceTarget(staging, target, log, now)
    } else if (o.toD1Sql !== undefined) {
      const { statements } = await writeD1Sql(staging, o.toD1Sql, now)
      log(`wrote ${statements} statements to ${o.toD1Sql}`)
    }

    // 6. attachments
    const surviving = new Set(
      (await staging.selectFrom('attachments').select('storageKey').execute()).map(
        (r) => r.storageKey,
      ),
    )
    const wanted = [...attachmentKeys].filter((k) => surviving.has(k)).length
    let restored = 0
    if (storage && !o.check && wanted > 0) {
      log('restoring attachments')
      restored = await restoreAttachments(o.file, rules, staging, storage, log)
    }

    const tables: RestoreReport['tables'] = {}
    for (const [t, v] of tally) tables[t] = v
    return {
      ok: true,
      backupId: manifest.backupId,
      schemaVersion: manifest.schemaVersion,
      targetMigration: latest.files.at(-1) ?? '',
      tables,
      indexes: await indexCounts(staging),
      attachments: { restored, missing: wanted - restored },
      secrets: o.dropSecrets ? 'dropped' : 'kept',
    }
  } finally {
    await staging?.destroy()
    if (stagingDir) await rm(stagingDir, { recursive: true, force: true })
    if (ownsTarget && target) await target.db.destroy()
  }
}
