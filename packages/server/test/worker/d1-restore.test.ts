// The D1 leg of the cross-platform round trip: the seed archive, converted by the Node command line
// (`restore --to-d1-sql`, built in global-setup.ts), is imported into a real (miniflare) D1, then
// the Workers backup job backs that D1 up into R2. Node → D1 → Workers backup, compared at each hop.
import { env } from 'cloudflare:workers'
import { describe, expect, inject, test } from 'vitest'
import { canonicalDump } from '../../src/backup/canonical'
import { D1_STATEMENT_MAX_BYTES, SqlSplitter } from '../../src/backup/d1-sql'
import { gunzip } from '../../src/backup/gzip'
import { backupTick, createBackupJob, segmentKey } from '../../src/backup/job'
import { parseTar } from '../../src/backup/tar'
import { createD1Db } from '../../src/db/d1'
import type { AppDeps } from '../../src/deps'
import { NODE_MAIL_CAPABILITIES } from '../../src/deps'
import { parseEnv } from '../../src/env'
import { createLogger } from '../../src/logging/logger'
import { createR2Store } from '../../src/storage/r2'
import { dumpWithoutLinks, linkGeneration } from '../fixtures/backup-seed'
import { SEED_LINK_GENERATION } from '../fixtures/seed-dataset'

const db = createD1Db(env.DB)
const deps: AppDeps = {
  db,
  dialect: 'd1',
  fetch: (input, init) => fetch(input, init),
  env: parseEnv({
    SUB2API_BASE_URL: 'https://sub2api.test',
    PUBLIC_URL: 'https://tickets.test',
    APP_SECRET: 'x'.repeat(40),
    DB_DRIVER: 'd1',
  }),
  now: () => Date.now(),
  logger: createLogger('error'),
  storage: createR2Store(env.ATTACHMENTS),
  mailCapabilities: NODE_MAIL_CAPABILITIES,
  mail: {},
  clientIpSource: 'cf-connecting-ip',
}

const isLinksRow = (l: string) => l.startsWith('{"key":"links",')
/** One order for both sides (the archive's pages come in primary-key order). */
const sorted = (xs: string[]) => [...xs].sort()

describe('seed archive → D1 → Workers backup', () => {
  test('the D1 SQL imports into D1 as the seed data, and the Workers backup of it decodes to the same rows', async () => {
    // 1. Node → D1: the statements of `restore --to-d1-sql`, run in one batch (one transaction).
    const splitter = new SqlSplitter()
    const statements = [...splitter.push(inject('seedD1Sql')), ...splitter.end()]
    expect(statements[0]).toBe('PRAGMA defer_foreign_keys = true')
    const enc = new TextEncoder()
    for (const s of statements) {
      expect(enc.encode(s).byteLength).toBeLessThanOrEqual(D1_STATEMENT_MAX_BYTES)
    }
    // a Workers backup under way when the restore runs: the import fails it
    await env.DB.prepare(
      `INSERT INTO backups (id, status, trigger, created_at, app_version, state_json, slice_rows,
        lease_until, updated_at) VALUES ('0190f000-0000-7000-8000-0000000000a1', 'running',
        'manual', 1, '0.0.0', 'null', 2000, 2, 1)`,
    ).run()
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)))
    expect(
      await env.DB.prepare(
        "SELECT status, error, lease_until FROM backups WHERE id = '0190f000-0000-7000-8000-0000000000a1'",
      ).first(),
    ).toEqual({ status: 'failed', error: 'superseded by restore', lease_until: null })

    const seed = inject('seedCanonical')
    expect(seed.tickets?.length).toBeGreaterThan(1)
    expect(await dumpWithoutLinks(db)).toEqual(seed)
    // ruling T6-3: links signed before the backup stop verifying after a restore
    expect(await linkGeneration(db)).toBeGreaterThan(SEED_LINK_GENERATION)

    // 2. D1 → Workers backup: the app's own job, one step per tick as under the 5-minute cron.
    const job = await createBackupJob(deps, {
      trigger: 'manual',
      includeAttachments: false,
      createdBy: 'rt-u0',
    })
    let status = ''
    for (let i = 0; i < 100 && status !== 'done'; i++) {
      await backupTick(deps)
      const row = await db
        .selectFrom('backups')
        .select(['status', 'error'])
        .where('id', '=', job.id)
        .executeTakeFirstOrThrow()
      expect(row.status, row.error ?? '').not.toBe('failed')
      status = row.status
    }
    expect(status).toBe('done')
    const { segments } = await db
      .selectFrom('backups')
      .select('segments')
      .where('id', '=', job.id)
      .executeTakeFirstOrThrow()

    // 3. Decode segment by segment.
    const raw: Uint8Array[] = []
    for (let i = 0; i < segments; i++) {
      const obj = await env.ATTACHMENTS.get(segmentKey(job.id, i))
      expect(obj, segmentKey(job.id, i)).not.toBeNull()
      raw.push(await gunzip(new Uint8Array(await (obj as R2ObjectBody).arrayBuffer())))
    }
    async function* chunks() {
      for (const r of raw) yield r
    }
    const lines: Record<string, string[]> = {}
    let manifest: { source?: { dialect: string; runtime: string } } = {}
    for await (const e of parseTar(chunks())) {
      if (e.name === 'manifest.json') manifest = JSON.parse(new TextDecoder().decode(e.data))
      const m = /^tables\/([a-z_]+)\/\d{5}\.jsonl$/.exec(e.name)
      if (!m) continue
      const t = m[1] as string
      lines[t] = [...(lines[t] ?? []), ...new TextDecoder().decode(e.data).split('\n').slice(0, -1)]
    }
    expect(manifest.source).toEqual({ dialect: 'd1', runtime: 'workers' })
    // the archive holds exactly the D1 data …
    const live = await canonicalDump(db)
    expect(Object.keys(lines).sort()).toEqual(Object.keys(live).sort())
    for (const [t, want] of Object.entries(live)) {
      expect(sorted(lines[t] ?? []), t).toEqual(sorted(want))
    }
    // … which is the seed, plus the job's own audit row (written before the backup's asOf)
    const decoded: Record<string, string[]> = {}
    for (const [t, got] of Object.entries(lines)) {
      decoded[t] = sorted(
        got.filter(
          (l) =>
            !(t === 'settings' && isLinksRow(l)) &&
            !(t === 'audit_logs' && l.includes('"action":"backup.create"')),
        ),
      )
    }
    expect(decoded).toEqual(
      Object.fromEntries(Object.entries(seed).map(([t, v]) => [t, sorted(v)])),
    )
  })
})
