import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RESTORE_EXIT_CODES, RestoreReport } from '@sub2api-ticket/shared'
import BetterSqlite3 from 'better-sqlite3'
import { afterAll, describe, expect, test } from 'vitest'
import { BACKUP_TABLES } from '../src/backup/tables'
import { writeD1Sql } from '../src/cli/d1-sql'
import { parseCliEnv, UsageError } from '../src/cli/env'
import { main } from '../src/cli/main'
import { createSqliteDb } from '../src/db/dialects'
import { migrateNode, migrationFiles } from '../src/db/migrate'
import { migrationsDir } from '../src/db/migrations-dir'
import type { Db } from '../src/db/schema'
import { APP_VERSION } from '../src/version'
import { dumpWithoutLinks } from './fixtures/archive-io'
import { seedOneRowPerTable } from './fixtures/backup-seed'

const SECRET = 'cli-secret-cli-secret-cli-secret-0123456'
const T = 1_700_000_000_000
const ATT_KEY = 'att/2023/11/00000000-0000-7000-8000-00000000000a'
const dbs: Db[] = []
afterAll(async () => {
  await Promise.all(dbs.map((d) => d.destroy()))
})

const newDir = () => mkdtempSync(join(tmpdir(), 'st-cli-'))

async function run(argv: string[], env: Record<string, string | undefined> = {}) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(argv, {
    env,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
  })
  const stdout = out.join('')
  return { code, stdout, stderr: err.join(''), lines: stdout.split('\n').filter(Boolean) }
}

/** One JSON line on stdout. */
function report(r: { lines: string[] }) {
  expect(r.lines).toHaveLength(1)
  return JSON.parse(r.lines[0] as string) as Record<string, unknown>
}

async function sqliteFile(dir: string, name: string, seed: boolean): Promise<string> {
  const path = join(dir, name)
  const db = createSqliteDb(path)
  dbs.push(db)
  await migrateNode(db, 'sqlite', migrationsDir('sqlite'))
  if (seed) {
    await seedOneRowPerTable(db, T)
    // consistent with the seeded ticket number (restore raises the counter to it)
    await db.updateTable('counters').set({ value: 1 }).execute()
  }
  return path
}

/** A seeded SQLite database with its attachment object, backed up through the CLI. */
async function cliBackup() {
  const dir = newDir()
  const src = await sqliteFile(dir, 'src.db', true)
  const storageDir = join(dir, 'att')
  mkdirSync(join(storageDir, 'att', '2023', '11'), { recursive: true })
  writeFileSync(join(storageDir, ...ATT_KEY.split('/')), new Uint8Array([9, 8, 7]))
  const out = join(dir, 'b.tar.gz')
  const r = await run(['backup', '--out', out, '--with-attachments'], {
    APP_SECRET: SECRET,
    DB_DRIVER: 'sqlite',
    SQLITE_PATH: src,
    STORAGE_DRIVER: 'local',
    STORAGE_DIR: storageDir,
  })
  expect(r.code, r.stderr).toBe(0)
  expect(report(r)).toMatchObject({ ok: true, file: out })
  // owner-only: the archive holds every row and the sealed secrets
  expect(statSync(out).mode & 0o777).toBe(0o600)
  expect(readdirSync(dir).filter((f) => f.endsWith('.partial'))).toEqual([])
  return { dir, src, out }
}

let shared: ReturnType<typeof cliBackup> | undefined
const backup = () => {
  shared ??= cliBackup()
  return shared
}

describe('cli', () => {
  test('--help exits 0; unknown arguments exit 1; --version prints APP_VERSION', async () => {
    const help = await run(['--help'])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain('sub2api-ticket restore <file>')
    const bogus = await run(['--bogus'])
    expect(bogus.code).toBe(1)
    // help goes to stderr; the JSON error stays one short line
    expect(bogus.stderr).toContain('sub2api-ticket restore <file>')
    expect(report(bogus)).toMatchObject({ ok: false, error: { code: 'USAGE' } })
    expect(bogus.stdout).not.toContain('Usage:')
    expect((await run([])).code).toBe(1)
    expect((await run(['restore', 'x.tar.gz', '--bogus'], { APP_SECRET: SECRET })).code).toBe(1)
    expect((await run(['backup'], { APP_SECRET: SECRET })).code).toBe(1)
    expect((await run(['restore'], { APP_SECRET: SECRET })).code).toBe(1)
    const v = await run(['--version'])
    expect(v.code).toBe(0)
    expect(v.stdout.trim()).toBe(APP_VERSION)
  })

  test('backup then restore into an empty database: one JSON line, equal data', async () => {
    const { dir, src, out } = await backup()
    const target = join(dir, `t-${Date.now()}.db`)
    const storageDir = join(dir, 'restored-att')
    const r = await run(['restore', out], {
      APP_SECRET: SECRET,
      DB_DRIVER: 'sqlite',
      SQLITE_PATH: target,
      STORAGE_DRIVER: 'local',
      STORAGE_DIR: storageDir,
    })
    expect(r.code, r.stderr).toBe(0)
    expect(report(r)).toMatchObject({ ok: true, attachments: { restored: 1, missing: 0 } })
    const a = createSqliteDb(src)
    const b = createSqliteDb(target)
    dbs.push(a, b)
    expect(await dumpWithoutLinks(b)).toEqual(await dumpWithoutLinks(a))
    expect(readFileSync(join(storageDir, ...ATT_KEY.split('/')))).toEqual(Buffer.from([9, 8, 7]))
  })

  test('restore exit codes follow RESTORE_EXIT_CODES, always one JSON line', async () => {
    const { dir, out } = await backup()
    const occupied = await sqliteFile(dir, `occ-${Date.now()}.db`, true)
    const env = { APP_SECRET: SECRET, DB_DRIVER: 'sqlite', SQLITE_PATH: occupied }

    const notEmpty = await run(['restore', out, '--skip-attachments'], env)
    expect(notEmpty.code).toBe(RESTORE_EXIT_CODES.TARGET_NOT_EMPTY)
    expect(report(notEmpty)).toMatchObject({ ok: false, error: { code: 'TARGET_NOT_EMPTY' } })

    const corrupt = join(dir, 'corrupt.tar.gz')
    writeFileSync(corrupt, readFileSync(out).subarray(0, 100))
    const c = await run(['restore', corrupt, '--force'], env)
    expect(c.code).toBe(RESTORE_EXIT_CODES.BACKUP_CORRUPT)
    expect(report(c)).toMatchObject({ ok: false, error: { code: 'BACKUP_CORRUPT' } })

    const wrongSecret = await run(['restore', out, '--force'], {
      ...env,
      APP_SECRET: 'z'.repeat(40),
    })
    expect(wrongSecret.code).toBe(RESTORE_EXIT_CODES.SECRET_MISMATCH)
    expect(report(wrongSecret)).toMatchObject({ error: { code: 'SECRET_MISMATCH' } })

    // STORAGE_DIR is a file: every put fails
    const blocker = join(dir, 'not-a-dir')
    writeFileSync(blocker, 'x')
    const storage = await run(['restore', out], {
      APP_SECRET: SECRET,
      DB_DRIVER: 'sqlite',
      SQLITE_PATH: join(dir, `s-${Date.now()}.db`),
      STORAGE_DRIVER: 'local',
      STORAGE_DIR: blocker,
    })
    expect(storage.code).toBe(RESTORE_EXIT_CODES.STORAGE_FAILED)
    expect(report(storage)).toMatchObject({ error: { code: 'STORAGE_FAILED' } })

    const missing = await run(['restore', join(dir, 'nope.tar.gz'), '--check'], env)
    expect(missing.code).toBe(RESTORE_EXIT_CODES.USAGE)
    expect(report(missing)).toMatchObject({ ok: false })
  })

  test('APP_SECRET is required by backup, restore and restore --check', async () => {
    const { dir, out } = await backup()
    for (const argv of [
      ['backup', '--out', join(dir, 'x.tar.gz')],
      ['restore', out],
      ['restore', out, '--check'],
    ]) {
      const r = await run(argv, { DB_DRIVER: 'sqlite', SQLITE_PATH: join(dir, 'y.db') })
      expect(r.code, argv.join(' ')).toBe(1)
      expect(r.stderr + r.stdout).toContain('APP_SECRET')
    }
  })

  test('--check and --to-d1-sql run without DB_DRIVER or SUB2API_BASE_URL', async () => {
    const { dir, out } = await backup()
    // targetMigration: the schema the restored data is in (restore.sh compares it with D1's)
    const latest = (await migrationFiles(migrationsDir('sqlite'))).at(-1)
    expect(latest).toMatch(/^\d{4}_\w+\.sql$/)
    const check = await run(['restore', out, '--check'], { APP_SECRET: SECRET })
    expect(check.code, check.stderr).toBe(0)
    expect(RestoreReport.parse(report(check))).toMatchObject({ ok: true, targetMigration: latest })

    const sqlFile = join(dir, 'restore.sql')
    const d1 = await run(['restore', out, '--to-d1-sql', sqlFile, '--skip-attachments'], {
      APP_SECRET: SECRET,
    })
    expect(d1.code, d1.stderr).toBe(0)
    expect(report(d1)).toMatchObject({ ok: true, targetMigration: latest })
    expect(readFileSync(sqlFile, 'utf8')).toMatch(/^PRAGMA defer_foreign_keys = true;/)
    expect(statSync(sqlFile).mode & 0o777).toBe(0o600)
  })

  test('STORAGE_DRIVER unset: a restore of an archive with attachments exits 1 before writing, unless --skip-attachments', async () => {
    const { dir, out } = await backup()
    const target = join(dir, `n-${Date.now()}.db`)
    const env = { APP_SECRET: SECRET, DB_DRIVER: 'sqlite', SQLITE_PATH: target }
    const r = await run(['restore', out], env)
    expect(r.code, r.stderr).toBe(1)
    expect(report(r)).toMatchObject({ ok: false, error: { code: 'USAGE' } })
    expect(r.stderr).toMatch(/1 attachments.*STORAGE_DRIVER.*--skip-attachments/s)
    // nothing was written: the target database was not even created
    expect(existsSync(target)).toBe(false)
    const d1 = await run(['restore', out, '--to-d1-sql', join(dir, 'n.sql')], {
      APP_SECRET: SECRET,
    })
    expect(d1.code, d1.stderr).toBe(1)
    expect(existsSync(join(dir, 'n.sql'))).toBe(false)

    const skip = await run(['restore', out, '--skip-attachments'], env)
    expect(skip.code, skip.stderr).toBe(0)
    expect(report(skip)).toMatchObject({ attachments: { restored: 0, missing: 1 } })
  })

  test('--tmp-dir is created (with its parents) when it does not exist', async () => {
    const { dir, out } = await backup()
    const tmp = join(dir, 'not', 'there', 'yet')
    const r = await run(['restore', out, '--check', '--tmp-dir', tmp], { APP_SECRET: SECRET })
    expect(r.code, r.stderr).toBe(0)
    // the staging directory inside it is removed again
    expect(readdirSync(tmp)).toEqual([])
  })

  test('restore --check reports the index count of every table it writes (restore.sh estimates D1 rows written)', async () => {
    const { out } = await backup()
    const r = await run(['restore', out, '--check'], { APP_SECRET: SECRET })
    expect(r.code, r.stderr).toBe(0)
    const { indexes } = RestoreReport.parse(report(r))
    // primary-key autoindexes count: every table has at least one
    expect(Object.keys(indexes).sort()).toEqual(
      [...BACKUP_TABLES.map((t) => t.name), 'rate_limits', 'ticket_presence'].sort(),
    )
    for (const n of Object.values(indexes)) expect(n).toBeGreaterThanOrEqual(1)
    // audit_logs: its primary key, created_at and target indexes
    expect(indexes.audit_logs).toBe(3)
  })

  test('backup --with-attachments without STORAGE_DRIVER exits 1', async () => {
    const { dir, src } = await backup()
    const r = await run(['backup', '--out', join(dir, 'z.tar.gz'), '--with-attachments'], {
      APP_SECRET: SECRET,
      DB_DRIVER: 'sqlite',
      SQLITE_PATH: src,
    })
    expect(r.code).toBe(1)
    expect(r.stderr + r.stdout).toContain('STORAGE_DRIVER')
  })

  test('backup --from-d1-export reads a wrangler d1 export', async () => {
    const { dir, src } = await backup()
    // An export shaped like `wrangler d1 export`: schema, rows, D1's internal tables.
    const raw = new BetterSqlite3(src, { readonly: true })
    const lines = ['PRAGMA defer_foreign_keys=TRUE;']
    lines.push(`CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;`)
    lines.push(`INSERT INTO "_cf_KV" VALUES('x','y');`)
    const tables = raw
      .prepare(
        `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
      )
      .all() as { name: string; sql: string }[]
    for (const t of tables) {
      lines.push(`${t.sql};`)
      for (const row of raw.prepare(`SELECT * FROM "${t.name}"`).all() as Record<
        string,
        unknown
      >[]) {
        const vals = Object.values(row).map((v) =>
          v === null
            ? 'NULL'
            : typeof v === 'number'
              ? String(v)
              : `'${String(v).replaceAll("'", "''")}'`,
        )
        lines.push(`INSERT INTO "${t.name}" VALUES(${vals.join(',')});`)
      }
    }
    for (const i of raw
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL`)
      .all() as { sql: string }[]) {
      lines.push(`${i.sql};`)
    }
    lines.push(`DELETE FROM sqlite_sequence;`)
    lines.push(`INSERT INTO "sqlite_sequence" VALUES('d1_migrations',6);`)
    raw.close()
    const dump = join(dir, 'd1.sql')
    writeFileSync(dump, `${lines.join('\n')}\n`)

    const out = join(dir, 'from-d1.tar.gz')
    const r = await run(['backup', '--out', out, '--from-d1-export', dump], { APP_SECRET: SECRET })
    expect(r.code, r.stderr).toBe(0)
    const target = join(dir, `d1t-${Date.now()}.db`)
    const rr = await run(['restore', out], {
      APP_SECRET: SECRET,
      DB_DRIVER: 'sqlite',
      SQLITE_PATH: target,
    })
    expect(rr.code, rr.stderr).toBe(0)
    const a = createSqliteDb(src)
    const b = createSqliteDb(target)
    dbs.push(a, b)
    expect(await dumpWithoutLinks(b)).toEqual(await dumpWithoutLinks(a))
  })
})

describe('parseCliEnv', () => {
  test('APP_SECRET always; DB only when needed; storage optional or required', () => {
    expect(() => parseCliEnv({}, { db: false, storage: 'none' })).toThrow(/APP_SECRET/)
    expect(() => parseCliEnv({ APP_SECRET: 'short' }, { db: false, storage: 'none' })).toThrow(
      UsageError,
    )
    expect(
      parseCliEnv({ APP_SECRET: SECRET, DB_DRIVER: 'bogus' }, { db: false, storage: 'none' }),
    ).toEqual({ APP_SECRET: SECRET })
    expect(() => parseCliEnv({ APP_SECRET: SECRET }, { db: true, storage: 'none' })).toThrow(
      /DB_DRIVER/,
    )
    expect(() =>
      parseCliEnv({ APP_SECRET: SECRET, DB_DRIVER: 'postgres' }, { db: true, storage: 'none' }),
    ).toThrow(/DATABASE_URL/)
    expect(() =>
      parseCliEnv({ APP_SECRET: SECRET, DB_DRIVER: 'd1' }, { db: true, storage: 'none' }),
    ).toThrow(/DB_DRIVER/)
    // no silent ./data/tickets.db default for a database the command writes or reads
    expect(() =>
      parseCliEnv({ APP_SECRET: SECRET, DB_DRIVER: 'sqlite' }, { db: true, storage: 'none' }),
    ).toThrow(/SQLITE_PATH/)
    expect(
      parseCliEnv({ APP_SECRET: SECRET, DB_DRIVER: 'sqlite' }, { db: false, storage: 'none' }),
    ).toEqual({ APP_SECRET: SECRET })
    expect(
      parseCliEnv(
        { APP_SECRET: SECRET, DB_DRIVER: 'sqlite', SQLITE_PATH: '/x.db' },
        {
          db: true,
          storage: 'optional',
        },
      ),
    ).toEqual({ APP_SECRET: SECRET, DB_DRIVER: 'sqlite', SQLITE_PATH: '/x.db' })
    expect(() => parseCliEnv({ APP_SECRET: SECRET }, { db: false, storage: 'required' })).toThrow(
      /STORAGE_DRIVER/,
    )
    expect(() =>
      parseCliEnv({ APP_SECRET: SECRET, STORAGE_DRIVER: 's3' }, { db: false, storage: 'optional' }),
    ).toThrow(/S3_ENDPOINT/)
    expect(() =>
      parseCliEnv({ APP_SECRET: SECRET, STORAGE_DRIVER: 'r2' }, { db: false, storage: 'optional' }),
    ).toThrow(/STORAGE_DRIVER/)
    expect(
      parseCliEnv(
        { APP_SECRET: SECRET, STORAGE_DRIVER: 'local' },
        {
          db: false,
          storage: 'optional',
        },
      ),
    ).toMatchObject({ STORAGE_DRIVER: 'local', STORAGE_DIR: './data/attachments' })
  })
})

describe('writeD1Sql', () => {
  test('a failure leaves neither the output nor a partial file', async () => {
    const dir = newDir()
    const db = createSqliteDb(join(dir, 'gone.db'))
    await db.destroy()
    await expect(writeD1Sql(db, join(dir, 'out.sql'))).rejects.toThrow()
    expect(readdirSync(dir).filter((f) => f.includes('out.sql'))).toEqual([])
  })
})
