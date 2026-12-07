// Node helper of scripts/cloudflare/selftest-local.sh (bundled by test/selftest/tsup.config.ts):
// the seed data set and the comparisons the shell script cannot do itself.
//
//   tool seed <migrations-dir> <seed.db>           seeds a new SQLite database (APP_SECRET seals)
//   tool counts <seed.db> <report.json>            restore report rows == seed rows, none dropped
//   tool compare <seed.db> <restored.db>           same data (links row aside), generation raised
//   tool blobs <seed.db> <dir>                     an object in a local store for every attachment
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { RestoreReport } from '@sub2api-ticket/shared'
import { canonicalDump } from '../../src/backup/canonical'
import { createSqliteDb } from '../../src/db/dialects'
import { migrateNode } from '../../src/db/migrate'
import type { Db } from '../../src/db/schema'
import { createLocalStore } from '../../src/storage/local'
import { dumpWithoutLinks, linkGeneration } from '../fixtures/backup-seed'
import { seedDataset } from '../fixtures/seed-dataset'

function fail(msg: string): never {
  process.stderr.write(`selftest: ${msg}\n`)
  process.exit(1)
}

async function withDb<T>(file: string, f: (db: Db) => Promise<T>): Promise<T> {
  const db = createSqliteDb(file)
  try {
    return await f(db)
  } finally {
    await db.destroy()
  }
}

async function main([cmd, a, b]: string[]): Promise<void> {
  if (!a || !b) fail('usage: tool seed|counts|compare|blobs <arg> <arg>')
  if (cmd === 'seed') {
    const secret = process.env.APP_SECRET
    if (!secret) fail('APP_SECRET is not set')
    await withDb(b, async (db) => {
      await migrateNode(db, 'sqlite', a)
      await seedDataset(db, secret)
    })
  } else if (cmd === 'counts') {
    const report = RestoreReport.parse(JSON.parse(readFileSync(b, 'utf8')))
    const dump = await withDb(a, canonicalDump)
    for (const [t, rows] of Object.entries(dump)) {
      const got = report.tables[t]
      const want = { rows: rows.length, dropped: 0, nulled: 0 }
      if (!isDeepStrictEqual(got, want)) {
        fail(`table ${t}: report ${JSON.stringify(got)}, seed ${JSON.stringify(want)}`)
      }
      process.stderr.write(`selftest: ${t}: ${rows.length} rows\n`)
    }
    const extra = Object.keys(report.tables).filter((t) => !(t in dump))
    if (extra.length > 0) fail(`report has unknown tables: ${extra.join(', ')}`)
    if (dump.tickets?.length === 0) fail('the seed has no tickets')
  } else if (cmd === 'compare') {
    const [want, wantGen] = await withDb(a, async (db) => [
      await dumpWithoutLinks(db),
      await linkGeneration(db),
    ])
    const [got, gotGen] = await withDb(b, async (db) => [
      await dumpWithoutLinks(db),
      await linkGeneration(db),
    ])
    for (const t of new Set([...Object.keys(want), ...Object.keys(got)])) {
      if (!isDeepStrictEqual(got[t], want[t])) fail(`table ${t} differs from the seed`)
    }
    if (wantGen === null || gotGen === null || gotGen <= wantGen) {
      fail(`links generation not raised: seed ${wantGen}, restored ${gotGen}`)
    }
    process.stderr.write(
      `selftest: data equals the seed; links generation ${wantGen} -> ${gotGen}\n`,
    )
  } else if (cmd === 'blobs') {
    const rows = await withDb(a, (db) =>
      db.selectFrom('attachments').select(['storageKey', 'mime']).execute(),
    )
    if (rows.length === 0) fail('the seed has no attachments')
    const store = createLocalStore(b)
    for (const r of rows)
      await store.put(r.storageKey, new TextEncoder().encode('selftest'), r.mime)
  } else {
    fail(`unknown command ${cmd}`)
  }
}

main(process.argv.slice(2)).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)))
