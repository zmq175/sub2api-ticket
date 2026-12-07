// Cross-platform round trip of one archive format: SQLite → PostgreSQL → SQLite → D1 SQL.
// The PostgreSQL legs run only with TEST_DATABASE_URL (CI); the SQLite and D1 SQL legs always run.
// The D1 leg inside workerd (import into a real D1, then the Workers backup job) is
// test/worker/d1-restore.test.ts; the wrangler scripts are scripts/cloudflare/selftest-local.sh.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TICKET_STATUSES } from '@sub2api-ticket/shared'
import BetterSqlite3 from 'better-sqlite3'
import { afterAll, describe, expect, test } from 'vitest'
import { D1_STATEMENT_MAX_BYTES, SqlSplitter } from '../src/backup/d1-sql'
import { backupToFile } from '../src/cli/backup'
import { restoreArchive } from '../src/cli/restore'
import { createSqliteDb } from '../src/db/dialects'
import { migrateNode } from '../src/db/migrate'
import type { Db } from '../src/db/schema'
import { dumpWithoutLinks, linkGeneration, readArchiveFile } from './fixtures/archive-io'
import { SEED_HUGE_BODY, SEED_LINK_GENERATION, seedDataset } from './fixtures/seed-dataset'
import { closeAll, freshDb, migrationsDir } from './helpers'

afterAll(closeAll)

const SECRET = 'roundtrip-secret-roundtrip-secret-012345'
const newDir = () => mkdtempSync(join(tmpdir(), 'st-roundtrip-'))
const opened: Db[] = []
afterAll(async () => {
  await Promise.all(opened.splice(0).map((d) => d.destroy()))
})

type NodeDialect = 'sqlite' | 'postgres'

async function backupOf(db: Db, dialect: NodeDialect): Promise<string> {
  const out = join(newDir(), 'backup.tar.gz')
  await backupToFile({
    env: { APP_SECRET: SECRET },
    out,
    includeAttachments: false,
    source: { db, dialect },
    storage: null,
  })
  return out
}

const restoreOptions = (file: string) => ({
  file,
  env: { APP_SECRET: SECRET },
  force: false,
  dropSecrets: false,
  skipAttachments: true,
  check: false,
  tmpDir: newDir(),
  log: () => {},
  storage: null,
})

async function restoreInto(file: string, dialect: NodeDialect): Promise<Db> {
  const target = await freshDb(dialect)
  const report = await restoreArchive({ ...restoreOptions(file), target: { db: target, dialect } })
  expect(report.ok).toBe(true)
  for (const [t, v] of Object.entries(report.tables)) {
    expect({ t, dropped: v.dropped, nulled: v.nulled }).toEqual({ t, dropped: 0, nulled: 0 })
  }
  return target
}

/** Restored data equals the seed everywhere but the `links` row, whose generation went up. */
async function expectSameAsSeed(db: Db, seed: Db): Promise<void> {
  const want = await dumpWithoutLinks(seed)
  // not vacuous: the seed's rows are all there to compare
  expect(want.tickets).toHaveLength(1 + TICKET_STATUSES.length)
  expect(want.messages).toHaveLength(4)
  expect(await dumpWithoutLinks(db)).toEqual(want)
  expect(await linkGeneration(db)).toBeGreaterThan(SEED_LINK_GENERATION)
}

/**
 * `restore --to-d1-sql`, then the file run the way D1 runs it: into a database migrated by the
 * same migrations (wrangler d1 migrations apply), all statements in one transaction.
 */
async function throughD1Sql(file: string): Promise<{ db: Db; statements: string[] }> {
  const dir = newDir()
  const sqlFile = join(dir, 'restore.sql')
  const report = await restoreArchive({ ...restoreOptions(file), toD1Sql: sqlFile })
  expect(report.ok).toBe(true)
  const text = readFileSync(sqlFile, 'utf8')
  const splitter = new SqlSplitter()
  const statements = [...splitter.push(text), ...splitter.end()]
  for (const s of statements) {
    expect(Buffer.byteLength(s), s.slice(0, 80)).toBeLessThanOrEqual(D1_STATEMENT_MAX_BYTES)
  }
  const path = join(dir, 'd1.db')
  const db = createSqliteDb(path)
  opened.push(db)
  await migrateNode(db, 'sqlite', migrationsDir('sqlite'))
  const raw = new BetterSqlite3(path)
  try {
    raw.pragma('foreign_keys = ON')
    raw.exec('BEGIN')
    raw.exec(text)
    raw.exec('COMMIT')
    expect(raw.pragma('foreign_key_check')).toEqual([])
  } finally {
    raw.close()
  }
  return { db, statements }
}

describe('cross-platform round trip', () => {
  test('SQLite → archive → SQLite and → D1 SQL equal the seed', async () => {
    const a = await freshDb('sqlite')
    await seedDataset(a, SECRET)
    const archive = await backupOf(a, 'sqlite')
    const manifest = JSON.parse(
      new TextDecoder().decode((await readArchiveFile(archive))[0]?.data),
    ) as { source: { dialect: string } }
    expect(manifest.source.dialect).toBe('sqlite')

    await expectSameAsSeed(await restoreInto(archive, 'sqlite'), a)

    const d1 = await throughD1Sql(archive)
    await expectSameAsSeed(d1.db, a)
    // the 160 KB body went in as an emptied INSERT plus appends, cut at code point boundaries
    const appends = (t: string) => d1.statements.filter((s) => s.startsWith(`UPDATE "${t}" SET`))
    expect(appends('messages').length).toBeGreaterThanOrEqual(2)
    // the outbox row: two ~49 KB values, each below the limit, together above it
    expect(appends('email_outbox').length).toBeGreaterThanOrEqual(1)
    const huge = await d1.db
      .selectFrom('messages')
      .select('body')
      .where('id', '=', 'rt-m-huge')
      .executeTakeFirstOrThrow()
    expect(huge.body).toBe(SEED_HUGE_BODY)
  })

  test.skipIf(!process.env.TEST_DATABASE_URL)(
    'SQLite A → archive a → PostgreSQL → archive b → SQLite C and → D1 SQL, all equal A',
    async () => {
      const a = await freshDb('sqlite')
      await seedDataset(a, SECRET)
      const archiveA = await backupOf(a, 'sqlite')

      const pg = await restoreInto(archiveA, 'postgres')
      await expectSameAsSeed(pg, a)

      const archiveB = await backupOf(pg, 'postgres')
      const manifest = JSON.parse(
        new TextDecoder().decode((await readArchiveFile(archiveB))[0]?.data),
      ) as { source: { dialect: string } }
      expect(manifest.source.dialect).toBe('postgres')

      await expectSameAsSeed(await restoreInto(archiveB, 'sqlite'), a)
      await expectSameAsSeed((await throughD1Sql(archiveB)).db, a)
    },
  )
})
