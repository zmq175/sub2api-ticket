// Node only. `sub2api-ticket backup`: the same archive the server writes, from a database (or a
// `wrangler d1 export` dump) into one local file.
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, rename, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_NOTE,
  type BackupManifest,
  type BackupSummary,
} from '@sub2api-ticket/shared'
import BetterSqlite3 from 'better-sqlite3'
import { SqlSplitter } from '../backup/d1-sql'
import { BACKUP_SEGMENT_MAX_BYTES_NODE } from '../backup/job'
import { currentSchema } from '../backup/rows'
import { secretCheck } from '../backup/secret-check'
import { BACKUP_TABLES } from '../backup/tables'
import { startWriter, stepWriter, summaryOf } from '../backup/writer'
import { createSqliteDb } from '../db/dialects'
import { migrateNode, migrationFiles } from '../db/migrate'
import { migrationsDir } from '../db/migrations-dir'
import type { Db } from '../db/schema'
import { uuidv7 } from '../ids'
import { createMemoryStore } from '../storage/memory'
import type { BlobStore } from '../storage/types'
import { APP_VERSION } from '../version'
import { type CliEnv, openCliDb, openCliStorage, UsageError } from './env'

export interface BackupToFileOptions {
  env: CliEnv
  out: string
  includeAttachments: boolean
  /** A `wrangler d1 export` SQL dump to back up instead of DB_DRIVER's database. */
  fromD1Export?: string
  /** Source database; opened from env DB_DRIVER when omitted (and no fromD1Export). */
  source?: { db: Db; dialect: 'sqlite' | 'postgres' }
  /** Attachment store; opened from env STORAGE_* when omitted. */
  storage?: BlobStore | null
  tmpDir?: string
  log?: (msg: string) => void
}

/** D1-internal tables in an export: never loaded. */
const D1_INTERNAL =
  /^(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INSERT\s+(?:OR\s+\w+\s+)?INTO|DELETE\s+FROM|UPDATE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+["`[]?(?:_cf_\w*|sqlite_sequence)\b/i
const TRANSACTION = /^(?:BEGIN(?:\s+\w+)?(?:\s+TRANSACTION)?|COMMIT|END)(?:\s+TRANSACTION)?$/i

/**
 * Loads a `wrangler d1 export` dump into a new SQLite file (streamed; D1's internal tables and the
 * dump's own transaction statements are skipped), then migrates that copy to this release.
 */
export async function loadD1Export(dump: string, dbFile: string): Promise<Db> {
  const raw = new BetterSqlite3(dbFile)
  try {
    raw.pragma('journal_mode = MEMORY')
    raw.pragma('synchronous = OFF')
    const splitter = new SqlSplitter()
    const run = (stmts: string[]) => {
      for (const s of stmts) {
        if (D1_INTERNAL.test(s) || TRANSACTION.test(s)) continue
        raw.exec(s)
      }
    }
    raw.exec('BEGIN')
    const stream = createReadStream(dump, { encoding: 'utf8' })
    for await (const chunk of stream) run(splitter.push(chunk as string))
    run(splitter.end())
    raw.exec('COMMIT')
  } finally {
    raw.close()
  }
  const db = createSqliteDb(dbFile)
  await migrateNode(db, 'sqlite', migrationsDir('sqlite'))
  return db
}

/** Writes a complete archive to `o.out` (via a temporary file next to it, renamed at the end). */
export async function backupToFile(o: BackupToFileOptions): Promise<BackupSummary> {
  const log = o.log ?? (() => {})
  let storage: BlobStore | null = null
  if (o.includeAttachments) {
    storage = o.storage === undefined ? openCliStorage(o.env) : o.storage
    if (!storage) {
      throw new UsageError('--with-attachments needs STORAGE_DRIVER (and its STORAGE_* settings)')
    }
  }
  let tmp: string | null = null
  let source = o.source ?? null
  let owned: Db | null = null
  let dialect: BackupManifest['source']['dialect']
  try {
    if (o.fromD1Export !== undefined) {
      tmp = await mkdtemp(join(o.tmpDir ?? tmpdir(), 'sub2api-ticket-d1-'))
      log(`loading ${o.fromD1Export}`)
      owned = await loadD1Export(o.fromD1Export, join(tmp, 'd1.db'))
      source = { db: owned, dialect: 'sqlite' }
      dialect = 'd1'
    } else {
      if (!source) {
        source = openCliDb(o.env)
        owned = source.db
      }
      dialect = source.dialect
    }
    const { db } = source
    const schema = await currentSchema(db)
    const latest = (await migrationFiles(migrationsDir('sqlite'))).at(-1)
    if (schema.migration !== latest) {
      throw new UsageError(
        `The database is at ${schema.migration}; this release expects ${latest}. Back up with the release that runs this database (start the server of this release once to migrate it first).`,
      )
    }
    const now = Date.now()
    const backupId = uuidv7()
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      backupId,
      appVersion: APP_VERSION,
      schemaVersion: schema.version,
      schemaMigration: schema.migration,
      createdAt: now,
      asOf: now,
      source: { dialect, runtime: 'cli' },
      tables: BACKUP_TABLES.map((t) => t.name),
      includeAttachments: o.includeAttachments,
      secretCheck: await secretCheck(o.env.APP_SECRET, backupId),
      note: BACKUP_MANIFEST_NOTE,
    }

    const partial = join(
      dirname(o.out),
      `.${basename(o.out)}.${randomBytes(6).toString('hex')}.partial`,
    )
    const fh = await open(partial, 'wx')
    let done = false
    try {
      const sink = {
        put: async (_index: number, bytes: Uint8Array) => {
          await fh.write(bytes)
        },
      }
      let state = startWriter(manifest)
      const io = { db, storage: storage ?? createMemoryStore() }
      const budget = {
        pages: Number.POSITIVE_INFINITY,
        rows: Number.POSITIVE_INFINITY,
        segmentBytes: BACKUP_SEGMENT_MAX_BYTES_NODE,
      }
      while (state.phase !== 'done') {
        state = await stepWriter(io, state, sink, budget)
        log(`wrote segment ${state.segment} (${state.phase})`)
      }
      await fh.close()
      await rename(partial, o.out)
      done = true
      const summary = summaryOf(state)
      if (summary.attachments.missing.length > 0) {
        log(`warning: ${summary.attachments.missing.length} attachment objects were missing`)
      }
      return summary
    } finally {
      if (!done) {
        await fh.close().catch(() => {})
        await unlink(partial).catch(() => {})
      }
    }
  } finally {
    await owned?.destroy()
    if (tmp) await rm(tmp, { recursive: true, force: true })
  }
}
