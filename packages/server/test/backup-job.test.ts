import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_NOTE,
  type BackupManifest,
  BackupSummary,
} from '@sub2api-ticket/shared'
import type { KyselyPlugin, PluginTransformQueryArgs, PluginTransformResultArgs } from 'kysely'
import { afterAll, describe, expect, test } from 'vitest'
import { canonicalDump } from '../src/backup/canonical'
import {
  BACKUP_DELETE_SEGMENTS_PER_TICK,
  BACKUP_SLICE_ROWS_MIN,
  BACKUP_SLICE_ROWS_START,
  backupFileName,
  backupTick,
  createBackupJob,
  listBackups,
  markDeleting,
  NODE_BACKUP_TICK_MS,
  segmentKey,
} from '../src/backup/job'
import { BACKUP_TABLES } from '../src/backup/tables'
import { parseTar, TAR_EOF } from '../src/backup/tar'
import { type StepBudget, startWriter, stepWriter, type WriterState } from '../src/backup/writer'
import type { Db } from '../src/db/schema'
import type { AppDeps } from '../src/deps'
import { putBackupSettings } from '../src/domain/backup-settings'
import { uuidv7 } from '../src/ids'
import { createMemoryStore } from '../src/storage/memory'
import type { BlobStore } from '../src/storage/types'
import { buildMutationArchive, MUTATION_IDS } from './fixtures/backup-mutations'
import { seedOneRowPerTable } from './fixtures/backup-seed'
import {
  closeAll,
  createTestContext,
  dialectsUnderTest,
  loginAs,
  type TestContext,
} from './helpers'

afterAll(closeAll)

const MIN = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const KIB = 1024
const enc = new TextEncoder()
const dec = new TextDecoder()

type Entry = { name: string; data: Uint8Array }

async function* once(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield data
}

async function readTar(raw: Uint8Array): Promise<Entry[]> {
  const out: Entry[] = []
  for await (const e of parseTar(once(raw))) out.push(e)
  return out
}

/** Every segment of an archive, gunzipped as one multi-member file (as `tar xzf` would). */
async function readArchive(segments: Uint8Array[]): Promise<Entry[]> {
  return readTar(new Uint8Array(gunzipSync(Buffer.concat(segments))))
}

const json = (e: Entry | undefined) => JSON.parse(dec.decode(e?.data)) as Record<string, unknown>

/** JSONL lines per table, in archive order. */
function tableLines(entries: Entry[]): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const e of entries) {
    const m = /^tables\/([a-z_]+)\/(\d{5})\.jsonl$/.exec(e.name)
    if (!m) continue
    const lines = dec.decode(e.data).split('\n')
    expect(lines.pop()).toBe('') // every line ends with \n
    out[m[1] as string] = [...(out[m[1] as string] ?? []), ...lines]
  }
  return out
}

const ms = (c: TestContext, iso: string) => c.advance(Date.parse(iso) - c.deps.now())

/** About 300 rows over every exported table. */
async function seedMany(db: Db, t = 1_700_000_000_000, bodyChars = 40): Promise<void> {
  await seedOneRowPerTable(db, t)
  // rows a little older than the test clock (which starts at 1_700_000_000_000), so asOf has them
  const base = t - 1000
  const category = await db.selectFrom('categories').select('id').executeTakeFirstOrThrow()
  const pad = (i: number) => String(i).padStart(4, '0')
  await db
    .insertInto('users')
    .values(
      Array.from({ length: 40 }, (_, i) => ({
        id: `u-${pad(i)}`,
        sub2apiUserId: 10_000 + i,
        email: `u${i}@x.com`,
        username: `user ${i}`,
        sub2apiRole: 'user',
        status: 'active',
        locale: null,
        createdAt: t,
        updatedAt: t,
      })),
    )
    .execute()
  await db
    .insertInto('settings')
    .values(
      Array.from({ length: 30 }, (_, i) => ({
        key: `k-${pad(i)}`,
        valueJson: JSON.stringify({ i }),
        updatedAt: t,
      })),
    )
    .execute()
  await db
    .insertInto('tickets')
    .values(
      Array.from({ length: 80 }, (_, i) => ({
        id: `t-${pad(i)}`,
        number: 100 + i,
        requesterId: `u-${pad(i % 40)}`,
        subject: `Ticket ${i} — ü`,
        categoryId: category.id,
        priority: 'normal',
        status: 'open',
        assigneeId: null,
        contextJson: null,
        createdAt: base + i,
        updatedAt: base + i,
        lastActivityAt: base + i,
        firstResponseAt: null,
        resolvedAt: null,
        closedAt: null,
        lastUserReplyAt: null,
        lastAgentReplyAt: null,
      })),
    )
    .execute()
  for (let k = 0; k < 120; k += 40) {
    await db
      .insertInto('messages')
      .values(
        Array.from({ length: 40 }, (_, j) => {
          const i = k + j
          return {
            id: `m-${pad(i)}`,
            ticketId: `t-${pad(i % 80)}`,
            authorId: `u-${pad(i % 40)}`,
            kind: 'reply',
            body: `message ${i} `.padEnd(bodyChars, 'x'),
            eventJson: null,
            createdAt: base + i,
          }
        }),
      )
      .execute()
  }
  await db
    .insertInto('auditLogs')
    .values(
      Array.from({ length: 30 }, (_, i) => ({
        id: `al-${pad(i)}`,
        actorId: null,
        action: 'settings.update',
        targetType: 'settings',
        targetId: `k-${pad(i)}`,
        dataJson: null,
        createdAt: base + i,
      })),
    )
    .execute()
}

function manifestOf(c: TestContext, includeAttachments = false): BackupManifest {
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    backupId: uuidv7(),
    appVersion: '0.0.0',
    schemaVersion: 6,
    schemaMigration: '0006_backup.sql',
    createdAt: c.deps.now(),
    asOf: c.deps.now(),
    source: { dialect: c.deps.dialect, runtime: 'node' },
    tables: BACKUP_TABLES.map((t) => t.name),
    includeAttachments,
    secretCheck: 'check',
    note: BACKUP_MANIFEST_NOTE,
  }
}

/** Runs the writer to the end with an in-memory sink. */
async function writeAll(c: TestContext, budget: StepBudget, includeAttachments = false) {
  const segments: Uint8Array[] = []
  const sink = {
    put: async (i: number, b: Uint8Array) => {
      expect(i).toBe(segments.length)
      segments.push(b)
    },
  }
  let state = startWriter(manifestOf(c, includeAttachments))
  let steps = 0
  while (state.phase !== 'done') {
    state = await stepWriter(
      { db: c.db, storage: c.deps.storage, now: c.deps.now },
      state,
      sink,
      budget,
    )
    if (++steps > 1000) throw new Error('writer does not finish')
  }
  return { state, segments, steps }
}

const UNLIMITED = Number.POSITIVE_INFINITY

async function jobRow(c: TestContext, id: string) {
  return c.db.selectFrom('backups').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
}

async function setBackup(c: TestContext, v: Partial<Parameters<typeof putBackupSettings>[2]>) {
  await putBackupSettings(c.deps, 'actor', {
    enabled: true,
    time: '03:00',
    keep: 30,
    includeAttachments: false,
    ...v,
  })
}

async function setTimezone(c: TestContext, timezone: string) {
  await c.db
    .insertInto('settings')
    .values({ key: 'general', valueJson: JSON.stringify({ timezone }), updatedAt: 0 })
    .execute()
}

/** One writer step per tick: the clock jumps past the Node tick allowance after each step. */
const oneStep = (c: TestContext) => ({
  betweenSteps: async () => c.advance(NODE_BACKUP_TICK_MS),
})

async function newJob(c: TestContext, includeAttachments = false) {
  return createBackupJob(c.deps, { trigger: 'manual', includeAttachments, createdBy: 'seed-u' })
}

/** Records every query's operation tree; `fail` makes matching queries throw. */
function tracer(fail?: (node: string) => boolean) {
  const queries: string[] = []
  const plugin: KyselyPlugin = {
    transformQuery(args: PluginTransformQueryArgs) {
      const text = JSON.stringify(args.node)
      queries.push(text)
      if (fail?.(text)) throw new Error('injected failure')
      return args.node
    },
    async transformResult(args: PluginTransformResultArgs) {
      return args.result
    },
  }
  return {
    queries,
    deps: (d: AppDeps): AppDeps => ({ ...d, db: d.db.withPlugin(plugin) }),
  }
}
const readsSettings = (q: string) => q.includes('"name":"settings"')

describe.each(dialectsUnderTest())('backup writer (%s)', (dialect) => {
  test('writer output is a valid tar.gz whose tables equal canonicalDump', async () => {
    const c = await createTestContext({ dialect })
    await seedMany(c.db)
    const { state, segments, steps } = await writeAll(c, {
      pages: UNLIMITED,
      rows: 50,
      segmentBytes: 8 * KIB * KIB,
    })
    expect(steps).toBeGreaterThan(6)
    const entries = await readArchive(segments)
    expect(entries[0]?.name).toBe('manifest.json')
    expect(json(entries[0])).toMatchObject({ backupId: state.backupId, format: BACKUP_FORMAT })
    expect(entries.at(-1)?.name).toBe('summary.json')
    const summary = BackupSummary.parse(json(entries.at(-1)))
    const dump = await canonicalDump(c.db)
    const lines = tableLines(entries)
    for (const t of BACKUP_TABLES) {
      expect(summary.tables[t.name], t.name).toBe(dump[t.name]?.length)
      expect([...(lines[t.name] ?? [])].sort(), t.name).toEqual(dump[t.name])
      // parts are numbered from 00001 without gaps
      const parts = entries.filter((e) => e.name.startsWith(`tables/${t.name}/`)).map((e) => e.name)
      expect(parts).toEqual(
        parts.map((_, i) => `tables/${t.name}/${String(i + 1).padStart(5, '0')}.jsonl`),
      )
    }
    expect(dump.messages).toHaveLength(121)
    expect(summary.attachments).toEqual({ count: 0, bytes: 0, missing: [], skipped: 0 })
  })

  test('segments never exceed the byte budget and no tar entry spans two segments', async () => {
    const c = await createTestContext({ dialect })
    await seedMany(c.db, 1_700_000_000_000, 400)
    const budget = 16 * KIB
    const { segments } = await writeAll(c, {
      pages: UNLIMITED,
      rows: UNLIMITED,
      segmentBytes: budget,
    })
    expect(segments.length).toBeGreaterThan(4)
    const names: string[] = []
    for (const [i, seg] of segments.entries()) {
      const raw = new Uint8Array(gunzipSync(seg))
      expect(raw.byteLength).toBeLessThanOrEqual(budget)
      expect(raw.byteLength % 512).toBe(0)
      const last = i === segments.length - 1
      // Each segment parses on its own: it holds whole entries only.
      const entries = await readTar(last ? raw : new Uint8Array([...raw, ...TAR_EOF]))
      if (i === 0) expect(entries.map((e) => e.name)).toEqual(['manifest.json'])
      if (last) expect(entries.at(-1)?.name).toBe('summary.json')
      names.push(...entries.map((e) => e.name))
    }
    expect((await readArchive(segments)).map((e) => e.name)).toEqual(names)
  })

  test('includeAttachments packs blobs; missing blobs are listed and do not fail the backup; purged attachments are skipped', async () => {
    const storage = createMemoryStore()
    const c = await createTestContext({ dialect, storage })
    await seedOneRowPerTable(c.db, c.deps.now())
    const key = (n: number) => `att/2023/11/00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
    const blob = (n: number, size: number) =>
      Uint8Array.from({ length: size }, (_, i) => (i * n) & 0xff)
    const backupId = '00000000-0000-7000-8000-0000000000bb'
    const secret = enc.encode('another backup segment')
    await storage.put(key(1), blob(1, 3000), 'image/png')
    await storage.put(key(3), blob(3, 100), 'image/png')
    await storage.put(key(4), blob(4, 20 * KIB), 'image/png')
    await storage.put(key(6), blob(6, 10), 'image/png')
    await storage.put(segmentKey(backupId, 0), secret, 'application/gzip')
    const row = (id: string, storageKey: string, extra: Record<string, number | null> = {}) => ({
      id,
      uploaderId: 'seed-u',
      ticketId: 'seed-t',
      messageId: 'seed-m',
      storageKey,
      mime: 'image/png',
      size: 1,
      width: 1,
      height: 1,
      filename: null,
      createdAt: c.deps.now(),
      linkedAt: c.deps.now(),
      ...extra,
    })
    // seed-a (from the seed) has no object either
    await c.db
      .insertInto('attachments')
      .values([
        row('a1', key(1)),
        row('a2', key(2)), // missing object
        row('a3', key(3), { purgedAt: c.deps.now() }), // purged by retention
        row('a4', key(4)), // larger than a segment
        row('a5', segmentKey(backupId, 0)), // crafted: not an attachment key
        row('a6', key(6), { createdAt: c.deps.now() + 1 }), // after asOf
      ])
      .execute()

    const { segments, state } = await writeAll(
      c,
      { pages: UNLIMITED, rows: UNLIMITED, segmentBytes: 16 * KIB },
      true,
    )
    const entries = await readArchive(segments)
    const att = entries.filter((e) => e.name.startsWith('attachments/'))
    expect(att.map((e) => e.name)).toEqual([`attachments/${key(1)}`, `attachments/${key(4)}`])
    expect(att[0]?.data).toEqual(blob(1, 3000))
    expect(att[1]?.data).toEqual(blob(4, 20 * KIB))
    // the oversized attachment fills a segment of its own
    const alone = segments.map((s) => new Uint8Array(gunzipSync(s)))
    expect(alone.some((raw) => raw.byteLength > 16 * KIB)).toBe(true)
    expect(entries.some((e) => e.name.includes('backups/'))).toBe(false)
    expect(entries.some((e) => dec.decode(e.data) === dec.decode(secret))).toBe(false)
    const summary = BackupSummary.parse(json(entries.at(-1)))
    expect(summary.attachments).toEqual({
      count: 2,
      bytes: 3000 + 20 * KIB,
      missing: [key(2), 'att/2023/11/00000000-0000-7000-8000-00000000000a'],
      skipped: 1,
    })
    expect(state.attachments.skipped).toBe(1)
    // the attachments table itself is exported whole (rows up to asOf)
    expect(summary.tables.attachments).toBe(6)
  })
})

describe.each(dialectsUnderTest())('backup jobs (%s)', (dialect) => {
  test('schedule creates one job per local day at or after the configured time', async () => {
    const c = await createTestContext({ dialect })
    await setTimezone(c, 'Asia/Shanghai')
    await setBackup(c, { time: '03:00' })
    // 02:59 in Shanghai (UTC+8)
    ms(c, '2023-11-15T18:59:00Z')
    expect(await backupTick(c.deps)).toMatchObject({ created: 0 })
    c.advance(MIN)
    expect(await backupTick(c.deps)).toMatchObject({ created: 1, steps: 0 })
    const [job] = await c.db.selectFrom('backups').selectAll().execute()
    expect(job).toMatchObject({ trigger: 'schedule', scheduledFor: '2023-11-16', status: 'queued' })
    // the next tick runs it to the end and does not create another for the same day
    expect(await backupTick(c.deps)).toMatchObject({ done: 1, created: 0 })
    c.advance(HOUR)
    expect(await backupTick(c.deps)).toMatchObject({ created: 0 })
    // 02:59 the next day: still nothing; 03:00: the next day's job
    ms(c, '2023-11-16T18:59:00Z')
    expect(await backupTick(c.deps)).toMatchObject({ created: 0 })
    c.advance(MIN)
    expect(await backupTick(c.deps)).toMatchObject({ created: 1 })
    const days = await c.db
      .selectFrom('backups')
      .select('scheduledFor')
      .orderBy('createdAt')
      .execute()
    expect(days.map((d) => d.scheduledFor)).toEqual(['2023-11-16', '2023-11-17'])

    const off = await createTestContext({ dialect })
    await setBackup(off, { enabled: false })
    ms(off, '2023-11-16T12:00:00Z')
    expect(await backupTick(off.deps)).toMatchObject({ created: 0 })
    expect(await off.db.selectFrom('backups').select('id').execute()).toEqual([])
  })

  test('schedule creation never throws and retries next tick', async () => {
    const c = await createTestContext({ dialect })
    await seedOneRowPerTable(c.db, c.deps.now())
    await setBackup(c, { time: '03:00' })
    ms(c, '2023-11-16T02:00:00Z')
    const manual = await newJob(c)
    // another worker holds the manual job's step lease at 03:00
    ms(c, '2023-11-16T03:00:00Z')
    await c.db
      .updateTable('backups')
      .set({ leaseUntil: c.deps.now() + MIN })
      .where('id', '=', manual.id)
      .execute()
    expect(await backupTick(c.deps)).toEqual({
      created: 0,
      steps: 0,
      done: 0,
      failed: 0,
      deletedSegments: 0,
    })
    // once the manual job is through, the scheduled one follows
    c.advance(2 * MIN)
    expect(await backupTick(c.deps)).toMatchObject({ done: 1, created: 1 })

    const f = await createTestContext({ dialect })
    await setBackup(f, { time: '03:00' })
    ms(f, '2023-11-16T04:00:00Z')
    const t = tracer((q) => q.includes('INSERT INTO backups'))
    await expect(backupTick(t.deps(f.deps))).resolves.toMatchObject({ created: 0 })
    expect(f.logs.some((l) => l.includes('scheduled backup could not be created'))).toBe(true)
    expect(await f.db.selectFrom('backups').select('id').execute()).toEqual([])
    f.advance(5 * MIN)
    expect(await backupTick(f.deps)).toMatchObject({ created: 1 })
  })

  test('settings are not read while a job is active', async () => {
    const c = await createTestContext({ dialect })
    await seedOneRowPerTable(c.db, c.deps.now())
    const idle = tracer()
    expect(await backupTick(idle.deps(c.deps))).toMatchObject({ created: 1 })
    expect(idle.queries.filter(readsSettings)).toHaveLength(1)
    await c.db.deleteFrom('backups').execute()

    await newJob(c)
    const busy = tracer()
    const deps = busy.deps(c.deps)
    // manifest step, then one page (counters): neither finishes the job
    await backupTick(deps, { ...oneStep(c), budget: { pages: 1 } })
    await backupTick(deps, { ...oneStep(c), budget: { pages: 1 } })
    expect(busy.queries.length).toBeGreaterThan(4)
    expect(busy.queries.filter(readsSettings)).toEqual([])
  })

  test('only one active job; manual create while running → 409 BACKUP_RUNNING', async () => {
    const c = await createTestContext({ dialect })
    await seedOneRowPerTable(c.db, c.deps.now())
    await setBackup(c, { enabled: false })
    const first = await newJob(c, true)
    expect(first).toMatchObject({ status: 'queued', trigger: 'manual', includeAttachments: 1 })
    await expect(newJob(c)).rejects.toMatchObject({ status: 409, code: 'BACKUP_RUNNING' })
    await backupTick(c.deps, oneStep(c))
    expect((await jobRow(c, first.id)).status).toBe('running')
    await expect(newJob(c)).rejects.toMatchObject({ status: 409, code: 'BACKUP_RUNNING' })
    const audits = await c.db
      .selectFrom('auditLogs')
      .select(['action', 'targetId', 'dataJson'])
      .where('action', '=', 'backup.create')
      .execute()
    expect(audits).toEqual([
      { action: 'backup.create', targetId: first.id, dataJson: '{"includeAttachments":true}' },
    ])
    await backupTick(c.deps)
    expect((await jobRow(c, first.id)).status).toBe('done')
    await expect(newJob(c)).resolves.toMatchObject({ status: 'queued' })
  })

  test('a killed step halves slice_rows, and three kills at the minimum fail with CPU_LIMIT', async () => {
    const c = await createTestContext({ dialect })
    await seedMany(c.db)
    await setBackup(c, { enabled: false })
    const job = await newJob(c)
    const step = { ...oneStep(c), budget: { pages: 1 } }
    const kill = async () => {
      // the step marker is still set and its lease has run out: the step never finished
      await c.db
        .updateTable('backups')
        .set({ stepStartedAt: c.deps.now() - 1000, leaseUntil: c.deps.now() - 1 })
        .where('id', '=', job.id)
        .execute()
    }
    await backupTick(c.deps, step)
    expect((await jobRow(c, job.id)).sliceRows).toBe(BACKUP_SLICE_ROWS_START)
    await kill()
    await backupTick(c.deps, step)
    expect(await jobRow(c, job.id)).toMatchObject({
      status: 'running',
      sliceRows: 1000,
      kills: 0,
      cleanSteps: 1,
      stepStartedAt: null,
    })
    // a live lease is not a kill: nothing happens
    await c.db
      .updateTable('backups')
      .set({ stepStartedAt: c.deps.now(), leaseUntil: c.deps.now() + MIN })
      .where('id', '=', job.id)
      .execute()
    expect(await backupTick(c.deps, step)).toMatchObject({ steps: 0 })
    expect((await jobRow(c, job.id)).sliceRows).toBe(1000)

    await c.db.updateTable('backups').set({ sliceRows: 60 }).where('id', '=', job.id).execute()
    await kill()
    await backupTick(c.deps, step)
    expect(await jobRow(c, job.id)).toMatchObject({ sliceRows: BACKUP_SLICE_ROWS_MIN, kills: 0 })
    for (const k of [1, 2]) {
      await kill()
      expect(await backupTick(c.deps, step)).toMatchObject({ steps: 1 })
      expect(await jobRow(c, job.id)).toMatchObject({ status: 'running', kills: k })
    }
    await kill()
    expect(await backupTick(c.deps, step)).toMatchObject({ steps: 0, failed: 1 })
    expect(await jobRow(c, job.id)).toMatchObject({
      status: 'failed',
      errorCode: 'CPU_LIMIT',
      kills: 3,
      stepStartedAt: null,
      leaseUntil: null,
    })
    const [dto] = await listBackups(c.deps)
    expect(dto?.error).toMatchObject({ code: 'CPU_LIMIT' })
  })

  test('three clean steps double slice_rows up to 2000', async () => {
    const c = await createTestContext({ dialect })
    await seedMany(c.db)
    await setBackup(c, { enabled: false })
    const job = await newJob(c)
    await c.db.updateTable('backups').set({ sliceRows: 250 }).where('id', '=', job.id).execute()
    const seen: number[] = []
    const cleans: number[] = []
    let step = 0
    await backupTick(c.deps, {
      budget: { pages: 1 },
      betweenSteps: async () => {
        const r = await jobRow(c, job.id)
        seen.push(r.sliceRows)
        cleans.push(r.cleanSteps)
        step++
        if (step === 13) {
          // killed while running step 14
          await c.db
            .updateTable('backups')
            .set({ stepStartedAt: c.deps.now() - 1, leaseUntil: c.deps.now() - 1 })
            .where('id', '=', job.id)
            .execute()
        }
      },
    })
    expect(seen.slice(0, 13)).toEqual([
      250, 250, 500, 500, 500, 1000, 1000, 1000, 2000, 2000, 2000, 2000, 2000,
    ])
    // the kill halves the slice and starts the clean count again
    expect(seen.slice(13, 16)).toEqual([1000, 1000, 2000])
    expect(cleans.slice(12, 16)).toEqual([1, 1, 2, 0])
    expect((await jobRow(c, job.id)).status).toBe('done')
  })

  test('a throwing step is retried and fails with STEP_FAILED after 5 consecutive failures', async () => {
    const mem = createMemoryStore()
    let broken = true
    const storage: BlobStore = {
      ...mem,
      put: async (k, d, t) => {
        if (broken) throw new Error(`disk full\nat line 2 ${'x'.repeat(300)}`)
        return mem.put(k, d, t)
      },
    }
    const c = await createTestContext({ dialect, storage })
    await seedOneRowPerTable(c.db, c.deps.now())
    await setBackup(c, { enabled: false })
    const job = await newJob(c)
    await backupTick(c.deps)
    let r = await jobRow(c, job.id)
    expect(r).toMatchObject({
      status: 'running',
      failures: 1,
      stepStartedAt: null,
      leaseUntil: null,
    })
    expect(r.error).toMatch(/^disk full at line 2 x+$/)
    expect(r.error?.length).toBe(200)
    // a success in between resets the count
    broken = false
    await backupTick(c.deps, oneStep(c))
    expect((await jobRow(c, job.id)).failures).toBe(0)
    broken = true
    for (let i = 1; i <= 4; i++) {
      expect(await backupTick(c.deps)).toMatchObject({ failed: 0 })
      expect((await jobRow(c, job.id)).failures).toBe(i)
    }
    expect(await backupTick(c.deps)).toMatchObject({ failed: 1 })
    r = await jobRow(c, job.id)
    expect(r).toMatchObject({ status: 'failed', errorCode: 'STEP_FAILED', failures: 5 })
    expect(r.finishedAt).toBe(c.deps.now())
  })

  test('jobs older than 48h fail with TIMEOUT', async () => {
    const c = await createTestContext({ dialect })
    await seedOneRowPerTable(c.db, c.deps.now())
    await setBackup(c, { enabled: false })
    const job = await newJob(c)
    await backupTick(c.deps, oneStep(c))
    c.advance(48 * HOUR)
    expect(await backupTick(c.deps)).toMatchObject({ failed: 1, steps: 0 })
    expect(await jobRow(c, job.id)).toMatchObject({ status: 'failed', errorCode: 'TIMEOUT' })
  })

  test('completing a job marks done jobs beyond keep as deleting; failed jobs older than 7 days too; deleting removes segments ≤ 200 per tick then the row', async () => {
    const c = await createTestContext({ dialect })
    await seedOneRowPerTable(c.db, c.deps.now())
    await setBackup(c, { enabled: false, keep: 2 })
    const ids: string[] = []
    for (let i = 0; i < 2; i++) {
      ids.push((await newJob(c)).id)
      await backupTick(c.deps)
      c.advance(MIN)
    }
    // an old failed job, and a recent one
    const failedAt = c.deps.now()
    await c.db
      .insertInto('backups')
      .values(
        ['f-old', 'f-new'].map((id, i) => ({
          id,
          status: 'failed',
          trigger: 'manual',
          scheduledFor: null,
          createdBy: null,
          createdAt: failedAt - (i === 0 ? 8 * DAY : DAY),
          startedAt: null,
          finishedAt: failedAt - (i === 0 ? 8 * DAY : DAY),
          asOf: null,
          appVersion: '0.0.0',
          schemaVersion: null,
          stateJson: 'null',
          summaryJson: null,
          sliceRows: 2000,
          stepStartedAt: null,
          leaseUntil: null,
          errorCode: 'STEP_FAILED',
          error: 'x',
          updatedAt: failedAt,
        })),
      )
      .execute()
    const statuses = async () =>
      Object.fromEntries(
        (await c.db.selectFrom('backups').select(['id', 'status']).execute()).map((r) => [
          r.id,
          r.status,
        ]),
      )
    expect(Object.values(await statuses()).filter((s) => s === 'deleting')).toEqual([])
    const third = await newJob(c)
    // the tick that completes the third job marks the oldest done and the old failed job
    await backupTick(c.deps, oneStep(c))
    await backupTick(c.deps, oneStep(c))
    expect(await statuses()).toMatchObject({
      [ids[0] as string]: 'deleting',
      [ids[1] as string]: 'done',
      [third.id]: 'done',
      'f-old': 'deleting',
      'f-new': 'failed',
    })
    const segs = (await jobRow(c, ids[0] as string)).segments
    expect(segs).toBeGreaterThan(1)
    expect(await c.deps.storage.get(segmentKey(ids[0] as string, 0))).not.toBeNull()
    // oldest first: f-old (an id no segment key can be made of: just the row), then the first
    // job's segments plus the one past them (a step in flight may have written it), then its row
    expect(await backupTick(c.deps)).toMatchObject({ deletedSegments: segs + 1 })
    expect(await statuses()).not.toHaveProperty(ids[0] as string)
    expect(await statuses()).not.toHaveProperty('f-old')
    for (let i = 0; i < segs; i++) {
      expect(await c.deps.storage.get(segmentKey(ids[0] as string, i))).toBeNull()
    }

    // a job with many segments takes several ticks of ≤ 200
    const big = ids[1] as string
    await c.db
      .updateTable('backups')
      .set({ status: 'deleting', segments: 450 })
      .where('id', '=', big)
      .execute()
    const counts: number[] = []
    for (let i = 0; i < 3; i++) counts.push((await backupTick(c.deps)).deletedSegments)
    expect(counts).toEqual([BACKUP_DELETE_SEGMENTS_PER_TICK, BACKUP_DELETE_SEGMENTS_PER_TICK, 51])
    expect(await statuses()).not.toHaveProperty(big)
    expect(await statuses()).toHaveProperty(third.id, 'done')
  })

  test('deleting a running job stops it at the next step', async () => {
    const c = await createTestContext({ dialect })
    await seedMany(c.db)
    await setBackup(c, { enabled: false })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const job = await newJob(c)
    await backupTick(c.deps, { ...oneStep(c), budget: { pages: 1 } })
    await backupTick(c.deps, { ...oneStep(c), budget: { pages: 1 } })
    expect(await jobRow(c, job.id)).toMatchObject({ status: 'running', segments: 2 })
    await markDeleting(c.deps, admin.userId, job.id)
    await expect(markDeleting(c.deps, admin.userId, 'nope')).rejects.toMatchObject({
      status: 404,
      code: 'BACKUP_NOT_FOUND',
    })
    const r = await backupTick(c.deps, { budget: { pages: 1 } })
    expect(r).toMatchObject({ steps: 0, deletedSegments: 3 })
    expect(await c.db.selectFrom('backups').select('id').execute()).toEqual([])
    expect(await c.deps.storage.get(segmentKey(job.id, 0))).toBeNull()
    expect(await c.deps.storage.get(segmentKey(job.id, 1))).toBeNull()
    const audit = await c.db
      .selectFrom('auditLogs')
      .select(['actorId', 'targetId'])
      .where('action', '=', 'backup.delete')
      .execute()
    expect(audit).toEqual([{ actorId: admin.userId, targetId: job.id }])
  })

  test('mutations between steps', async () => {
    const c = await createTestContext({ dialect })
    const { file, expected } = await buildMutationArchive(c)
    expect(expected).toEqual({ teamMembersNulled: 1, ticketsNulled: 1, ticketTagsDropped: 1 })
    expect(file).toMatch(/sub2api-ticket-backup-\d{8}-\d{6}-[0-9a-f]{8}\.tar\.gz$/)
    const entries = await readArchive([new Uint8Array(readFileSync(file))])
    const manifest = json(entries[0]) as unknown as BackupManifest
    const rows = Object.fromEntries(
      Object.entries(tableLines(entries)).map(([t, ls]) => [
        t,
        ls.map((l) => JSON.parse(l) as Record<string, unknown>),
      ]),
    )
    const ids = (t: string) => (rows[t] ?? []).map((r) => r.id)
    // nothing created after asOf
    const late = await c.db
      .selectFrom('tickets')
      .select('createdAt')
      .where('id', '=', MUTATION_IDS.ticket)
      .executeTakeFirstOrThrow()
    expect(late.createdAt).toBeGreaterThan(manifest.asOf)
    expect(ids('tickets')).not.toContain(MUTATION_IDS.ticket)
    expect(ids('messages')).not.toContain(MUTATION_IDS.message)
    // the new agent is not in users, but their team_members row and assigned ticket are
    expect(ids('users')).not.toContain(MUTATION_IDS.agent)
    expect(rows.team_members).toContainEqual(
      expect.objectContaining({ id: MUTATION_IDS.teamMember, user_id: MUTATION_IDS.agent }),
    )
    expect(rows.tickets).toContainEqual(
      expect.objectContaining({ id: MUTATION_IDS.seededTicket, assignee_id: MUTATION_IDS.agent }),
    )
    // the new tag is not in tags, but its ticket_tags row is
    expect(ids('tags')).not.toContain(MUTATION_IDS.tag)
    expect(rows.ticket_tags).toContainEqual({
      ticket_id: MUTATION_IDS.seededTicket,
      tag_id: MUTATION_IDS.tag,
    })
  })

  test('Node tick runs steps until done or 20 s', async () => {
    const c = await createTestContext({ dialect })
    await seedMany(c.db)
    await setBackup(c, { enabled: false })
    const job = await newJob(c)
    expect(await backupTick(c.deps)).toMatchObject({ steps: 2, done: 1 })
    const [dto] = await listBackups(c.deps)
    expect(dto).toMatchObject({
      id: job.id,
      status: 'done',
      createdBy: { id: 'seed-u', name: 'seed' },
      schemaVersion: 6,
      progress: { table: null, attachments: 0 },
      summary: { attachments: { count: 0, bytes: 0, missing: 0 } },
      error: null,
    })
    expect(dto?.sizeBytes).toBeGreaterThan(0)
    expect(dto?.summary?.tables.messages).toBe(121)
    expect(backupFileName({ id: job.id, createdAt: Date.UTC(2026, 11, 8, 3, 4, 5) })).toBe(
      `sub2api-ticket-backup-20261208-030405-${job.id.slice(0, 8)}.tar.gz`,
    )

    // a slow tick stops after 20 s of steps; the next tick goes on
    const slow = await newJob(c)
    const seen: WriterState[] = []
    const hooks = {
      budget: { pages: 1 },
      betweenSteps: async (s: WriterState) => {
        seen.push(s)
        c.advance(15_000)
      },
    }
    expect(await backupTick(c.deps, hooks)).toMatchObject({ steps: 2, done: 0 })
    expect(seen.map((s) => s.phase)).toEqual(['tables', 'tables'])
    const [running] = await listBackups(c.deps)
    expect(running).toMatchObject({
      id: slow.id,
      status: 'running',
      progress: { table: 'settings', rows: 1 },
    })
    expect(await backupTick(c.deps, hooks)).toMatchObject({ steps: 2 })
  })

  test('backup settings: admin reads defaults and saves a complete object', async () => {
    const c = await createTestContext({ dialect })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const h = { authorization: `Bearer ${admin.session}`, 'content-type': 'application/json' }
    let r = await c.app.request('/api/admin/settings/backup', { headers: h })
    expect(await r.json()).toEqual({
      enabled: true,
      time: '03:00',
      keep: 30,
      includeAttachments: false,
    })
    const v = { enabled: false, time: '23:59', keep: 365, includeAttachments: true }
    r = await c.app.request('/api/admin/settings/backup', {
      method: 'PUT',
      headers: h,
      body: JSON.stringify(v),
    })
    expect(r.status).toBe(200)
    r = await c.app.request('/api/admin/settings/backup', { headers: h })
    expect(await r.json()).toEqual(v)
    for (const bad of [
      { ...v, time: '24:00' },
      { ...v, keep: 0 },
      { ...v, extra: 1 },
    ]) {
      r = await c.app.request('/api/admin/settings/backup', {
        method: 'PUT',
        headers: h,
        body: JSON.stringify(bad),
      })
      expect(r.status).toBe(400)
    }
  })
})
