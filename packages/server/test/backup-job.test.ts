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
  BACKUP_KILLS_AT_MIN,
  BACKUP_LEASE_MS,
  BACKUP_SLICE_ROWS_MIN,
  BACKUP_SLICE_ROWS_START,
  BACKUP_TIMEOUT_MS,
  backupFileName,
  backupTick,
  createBackupJob,
  listBackups,
  markDeleting,
  NODE_BACKUP_TICK_MS,
  segmentKey,
} from '../src/backup/job'
import { afterCleanStep, afterKill } from '../src/backup/slice'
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

/** A failed manual job that finished at `finishedAt` (no segments: its id forms no key). */
async function insertFailed(c: TestContext, id: string, finishedAt: number) {
  await c.db
    .insertInto('backups')
    .values({
      id,
      status: 'failed',
      trigger: 'manual',
      scheduledFor: null,
      createdBy: null,
      createdAt: finishedAt,
      startedAt: null,
      finishedAt,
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
      updatedAt: finishedAt,
    })
    .execute()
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

/** Memory store whose next writes can hang forever (a step the platform killed mid-way). */
function hangableStore() {
  const mem = createMemoryStore()
  let hang = false
  let reached: (() => void) | null = null
  const storage: BlobStore = {
    ...mem,
    put: async (k, d, t) => {
      if (!hang) return mem.put(k, d, t)
      reached?.()
      return new Promise<void>(() => {})
    },
  }
  return {
    storage,
    /** Starts `tick`, waits until its step hangs at the segment write, lets the lease run out. */
    async killNextStep(c: TestContext, tick: () => Promise<unknown>): Promise<void> {
      hang = true
      const at = new Promise<void>((r) => {
        reached = r
      })
      const finished = tick().then(() => {
        throw new Error('the step finished without writing a segment')
      })
      await Promise.race([at, finished])
      hang = false
      reached = null
      c.advance(BACKUP_LEASE_MS + 1)
    },
  }
}

/** Memory store with a hook before each write resolves, and a record of deletions. */
function hookedStore(onPut: (key: string, n: number) => Promise<void>) {
  const mem = createMemoryStore()
  const deleted: string[] = []
  const keys = new Set<string>()
  let n = 0
  const storage: BlobStore = {
    ...mem,
    put: async (k, d, t) => {
      await mem.put(k, d, t)
      keys.add(k)
      await onPut(k, ++n)
    },
    delete: async (k) => {
      deleted.push(k)
      keys.delete(k)
      return mem.delete(k)
    },
  }
  return { storage, deleted, keys }
}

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
    // the attachments table is exported up to asOf, without the row restore would refuse
    expect(summary.tables.attachments).toBe(5)
    expect(tableLines(entries).attachments?.some((l) => l.includes('"a5"'))).toBe(false)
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

  test('a scheduled backup starts only within two hours of its time; a missed window waits for the next day', async () => {
    const c = await createTestContext({ dialect })
    await setTimezone(c, 'Asia/Shanghai')
    await setBackup(c, { time: '03:00' })
    // deployed at 05:00 Shanghai (21:00 UTC): the window [03:00, 05:00) has passed
    ms(c, '2023-11-15T21:00:00Z')
    expect(await backupTick(c.deps)).toMatchObject({ created: 0 })
    ms(c, '2023-11-16T09:00:00Z') // 17:00: still nothing today
    expect(await backupTick(c.deps)).toMatchObject({ created: 0 })
    ms(c, '2023-11-16T18:59:00Z') // 02:59 the next day
    expect(await backupTick(c.deps)).toMatchObject({ created: 0 })
    ms(c, '2023-11-16T19:00:00Z') // 03:00
    expect(await backupTick(c.deps)).toMatchObject({ created: 1 })
    // the last minute of the window still catches up (a tick missed at 03:00)
    const late = await createTestContext({ dialect })
    await setTimezone(late, 'Asia/Shanghai')
    await setBackup(late, { time: '03:00' })
    ms(late, '2023-11-16T20:59:00Z') // 04:59
    expect(await backupTick(late.deps)).toMatchObject({ created: 1 })
    const [job] = await late.db.selectFrom('backups').selectAll().execute()
    expect(job).toMatchObject({ scheduledFor: '2023-11-17' })

    // a window across midnight: 23:30 → 01:30 belongs to the day it started
    const night = await createTestContext({ dialect })
    await setBackup(night, { time: '23:30' })
    ms(night, '2023-11-16T01:30:00Z') // UTC (no timezone set): 01:30, the window has ended
    expect(await backupTick(night.deps)).toMatchObject({ created: 0 })
    ms(night, '2023-11-16T23:29:00Z')
    expect(await backupTick(night.deps)).toMatchObject({ created: 0 })
    ms(night, '2023-11-17T00:30:00Z')
    expect(await backupTick(night.deps)).toMatchObject({ created: 1 })
    const [n] = await night.db.selectFrom('backups').selectAll().execute()
    expect(n).toMatchObject({ scheduledFor: '2023-11-16' })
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
    ms(c, '2023-11-15T03:00:00Z') // within the default schedule's window (03:00 UTC)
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

  test('a killed step halves slice_rows, and three consecutive kills at the minimum fail with CPU_LIMIT', async () => {
    const h = hangableStore()
    const c = await createTestContext({ dialect, storage: h.storage })
    await seedMany(c.db)
    await setBackup(c, { enabled: false })
    const job = await newJob(c)
    const step = { ...oneStep(c), budget: { pages: 1 } }
    /** A tick whose step never finishes (its segment write hangs), then the lease runs out. */
    const killedTick = () => h.killNextStep(c, () => backupTick(c.deps, step))
    await backupTick(c.deps, step)
    expect((await jobRow(c, job.id)).sliceRows).toBe(BACKUP_SLICE_ROWS_START)
    await killedTick()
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

    await c.db
      .updateTable('backups')
      .set({ sliceRows: 60, stepStartedAt: null, leaseUntil: null })
      .where('id', '=', job.id)
      .execute()
    await killedTick()
    await backupTick(c.deps, step)
    expect(await jobRow(c, job.id)).toMatchObject({ sliceRows: BACKUP_SLICE_ROWS_MIN, kills: 0 })
    // a kill followed by a clean step starts the count again
    await killedTick()
    await backupTick(c.deps, step)
    expect(await jobRow(c, job.id)).toMatchObject({ status: 'running', kills: 0, cleanSteps: 1 })
    // three kills in a row at the minimum
    await killedTick() // its step hangs
    await killedTick() // kill 1 detected, its step hangs too
    await killedTick() // kill 2
    expect(await jobRow(c, job.id)).toMatchObject({ status: 'running', kills: 2 })
    expect(await backupTick(c.deps, step)).toMatchObject({ steps: 0, failed: 1 })
    const failed = await jobRow(c, job.id)
    expect(failed).toMatchObject({
      status: 'failed',
      errorCode: 'CPU_LIMIT',
      kills: 3,
      stepStartedAt: null,
      leaseUntil: null,
    })
    // not on Workers: nothing says the platform stopped it
    expect(failed.error).toBe(
      `Steps kept stopping before they finished (${BACKUP_KILLS_AT_MIN} times in a row at ${BACKUP_SLICE_ROWS_MIN} rows per step)`,
    )
    const [dto] = await listBackups(c.deps)
    expect(dto?.error).toMatchObject({ code: 'CPU_LIMIT' })
  })

  test('kill and clean-step accounting', () => {
    const at = (slice: number, kills = 0, clean = 0) => ({ slice, kills, clean })
    // above the minimum a kill halves the slice (never below it) and restarts the clean count
    expect(afterKill(at(2000, 0, 2))).toEqual({ ...at(1000), fail: false })
    expect(afterKill(at(60, 0, 1))).toEqual({ ...at(BACKUP_SLICE_ROWS_MIN), fail: false })
    // at the minimum it counts; the third in a row fails
    expect(afterKill(at(50))).toEqual({ ...at(50, 1), fail: false })
    expect(afterKill(at(50, 2))).toEqual({ ...at(50, 3), fail: true })
    // a clean step resets the kills; the third in a row doubles the slice (up to 2000)
    expect(afterCleanStep(at(50, 2, 0))).toEqual(at(50, 0, 1))
    expect(afterCleanStep(at(250, 0, 2))).toEqual(at(500, 0, 0))
    expect(afterCleanStep(at(2000, 0, 2))).toEqual(at(2000, 0, 0))
    expect(afterCleanStep(at(1500, 0, 2))).toEqual(at(BACKUP_SLICE_ROWS_START, 0, 0))
    // kill, clean, clean, kill, clean, clean, kill: never three in a row
    let s = at(50)
    const fails: boolean[] = []
    for (const e of ['kill', 'clean', 'clean', 'kill', 'clean', 'clean', 'kill']) {
      if (e === 'clean') s = afterCleanStep(s)
      else {
        const k = afterKill(s)
        fails.push(k.fail)
        s = { slice: k.slice, kills: k.kills, clean: k.clean }
      }
    }
    expect(fails).toEqual([false, false, false])
    expect(s).toEqual(at(50, 1, 0))
    // kill, kill, kill: fails
    s = at(50)
    const k1 = afterKill(s)
    const k2 = afterKill(k1)
    expect(afterKill(k2).fail).toBe(true)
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

  test('jobs older than 7 days fail with TIMEOUT', async () => {
    const c = await createTestContext({ dialect })
    await seedOneRowPerTable(c.db, c.deps.now())
    await setBackup(c, { enabled: false })
    const job = await newJob(c)
    await backupTick(c.deps, oneStep(c))
    // a large database on Workers takes days: 48 hours is not a timeout any more
    c.advance(7 * DAY - MIN)
    expect(await backupTick(c.deps, { ...oneStep(c), budget: { pages: 1 } })).toMatchObject({
      failed: 0,
      steps: 1,
    })
    c.advance(MIN)
    expect(await backupTick(c.deps)).toMatchObject({ failed: 1, steps: 0 })
    expect(await jobRow(c, job.id)).toMatchObject({
      status: 'failed',
      errorCode: 'TIMEOUT',
      error: 'The backup did not finish within 7 days',
    })
  })

  test('failed jobs older than 7 days are marked for deletion whenever no job is active, even if no job ever finishes', async () => {
    const c = await createTestContext({ dialect })
    await setBackup(c, { enabled: false })
    const now = c.deps.now()
    await insertFailed(c, 'f-old', now - 8 * DAY)
    await insertFailed(c, 'f-new', now - DAY)
    const status = async (id: string) => (await jobRow(c, id)).status
    // an active job: left alone (the job goes first)
    await seedOneRowPerTable(c.db, now)
    const job = await newJob(c)
    await backupTick(c.deps, { ...oneStep(c), budget: { pages: 1 } })
    expect(await status('f-old')).toBe('failed')
    await c.db.deleteFrom('backups').where('id', '=', job.id).execute()
    // no active job: one guarded UPDATE, within the idle tick's budget
    const t = tracer()
    expect(await backupTick(t.deps(c.deps))).toMatchObject({ created: 0 })
    expect(t.queries.length).toBeLessThanOrEqual(4)
    expect(await status('f-old')).toBe('deleting')
    expect(await status('f-new')).toBe('failed')
    expect(c.logs.some((l) => l.includes('failed backups expired'))).toBe(true)
    // the next tick deletes it (a row whose id forms no segment key: just the row)
    await backupTick(c.deps)
    expect(await c.db.selectFrom('backups').select('id').execute()).toEqual([{ id: 'f-new' }])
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

  test('two creates at once give one job and one 409', async () => {
    const c = await createTestContext({ dialect })
    await setBackup(c, { enabled: false })
    const rs = await Promise.allSettled([newJob(c), newJob(c)])
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = rs.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toMatchObject({ status: 409, code: 'BACKUP_RUNNING' })
    expect(await c.db.selectFrom('backups').select('id').execute()).toHaveLength(1)
    const audits = await c.db
      .selectFrom('auditLogs')
      .select('id')
      .where('action', '=', 'backup.create')
      .execute()
    expect(audits).toHaveLength(1)
  })

  test('TIMEOUT and CPU_LIMIT are counted and logged only by the tick whose update landed', async () => {
    const c = await createTestContext({ dialect })
    await seedOneRowPerTable(c.db, c.deps.now())
    await setBackup(c, { enabled: false })
    await newJob(c)
    await backupTick(c.deps, oneStep(c))
    c.advance(BACKUP_TIMEOUT_MS)
    // two ticks read the same job; only one failure lands
    let both = await Promise.all([backupTick(c.deps), backupTick(c.deps)])
    expect(both.map((r) => r.failed).sort()).toEqual([0, 1])
    expect(c.logs.filter((l) => l.includes('backup timed out'))).toHaveLength(1)

    const job = await newJob(c)
    await backupTick(c.deps, oneStep(c))
    // two kills in a row at the minimum already; a third is found by both ticks
    await c.db
      .updateTable('backups')
      .set({
        sliceRows: BACKUP_SLICE_ROWS_MIN,
        kills: 2,
        stepStartedAt: c.deps.now() - 1,
        leaseUntil: c.deps.now() - 1,
      })
      .where('id', '=', job.id)
      .execute()
    both = await Promise.all([backupTick(c.deps), backupTick(c.deps)])
    expect(both.map((r) => r.failed).sort()).toEqual([0, 1])
    expect(c.logs.filter((l) => l.includes('steps keep stopping'))).toHaveLength(1)
    expect(await jobRow(c, job.id)).toMatchObject({ status: 'failed', errorCode: 'CPU_LIMIT' })
  })

  test('a job marked for deletion mid-step: the step does not count and its unrecorded segment is deleted with the rest', async () => {
    let markNext = false
    let jobId = ''
    const h = hookedStore(async () => {
      if (!markNext) return
      markNext = false
      // the admin deletes the job while this step's segment is being written
      await markDeleting(c.deps, 'seed-u', jobId)
    })
    const c = await createTestContext({ dialect, storage: h.storage })
    await seedMany(c.db)
    await setBackup(c, { enabled: false })
    // objects of something else that must stay untouched
    const other = '00000000-0000-7000-8000-0000000000cc'
    const att = 'att/2023/11/00000000-0000-7000-8000-0000000000dd'
    await h.storage.put(segmentKey(other, 0), enc.encode('x'), 'application/gzip')
    await h.storage.put(segmentKey(other, 3), enc.encode('x'), 'application/gzip')
    await h.storage.put(att, enc.encode('x'), 'image/png')
    jobId = (await newJob(c)).id
    const step = { ...oneStep(c), budget: { pages: 1 } }
    await backupTick(c.deps, step)
    await backupTick(c.deps, step)
    expect(await jobRow(c, jobId)).toMatchObject({ status: 'running', segments: 2 })

    markNext = true
    const seen: WriterState[] = []
    const r = await backupTick(c.deps, {
      budget: { pages: 1 },
      betweenSteps: async (st) => {
        seen.push(st)
      },
    })
    // the write-back did not land: no step counted, no hook; the lease was released, so the same
    // tick went on to delete segments 0, 1 and the unrecorded 2, then the row
    expect(seen).toEqual([])
    expect(r).toMatchObject({ steps: 0, done: 0, deletedSegments: 3 })
    expect(h.deleted).toEqual([0, 1, 2].map((i) => segmentKey(jobId, i)))
    expect([...h.keys].sort()).toEqual([att, segmentKey(other, 0), segmentKey(other, 3)].sort())
    expect(await c.db.selectFrom('backups').select('id').execute()).toEqual([])
  })

  test('a finishing step whose write-back missed is not reported done', async () => {
    let jobId = ''
    const h = hookedStore(async (_k, n) => {
      if (n === 2) await markDeleting(c.deps, 'seed-u', jobId)
    })
    const c = await createTestContext({ dialect, storage: h.storage })
    await seedOneRowPerTable(c.db, c.deps.now())
    await setBackup(c, { enabled: false })
    jobId = (await newJob(c)).id
    // manifest step (write 1), then everything else in one step (write 2, the last segment)
    expect(await backupTick(c.deps)).toMatchObject({ steps: 1, done: 0, deletedSegments: 2 })
    expect(c.logs.some((l) => l.includes('backup finished'))).toBe(false)
  })

  test('a fifth failure whose write-back missed does not count as failed', async () => {
    let jobId = ''
    let breakNext = false
    const h = hookedStore(async () => {
      if (!breakNext) return
      await markDeleting(c.deps, 'seed-u', jobId)
      throw new Error('disk full')
    })
    const c = await createTestContext({ dialect, storage: h.storage })
    await seedOneRowPerTable(c.db, c.deps.now())
    await setBackup(c, { enabled: false })
    jobId = (await newJob(c)).id
    await c.db.updateTable('backups').set({ failures: 4 }).where('id', '=', jobId).execute()
    breakNext = true
    const r = await backupTick(c.deps)
    expect(r).toMatchObject({ failed: 0, steps: 0 })
    expect((await jobRow(c, jobId)).status).toBe('deleting')
  })

  test('a step that fails after writing its segment is redone without duplicating rows', async () => {
    const h = hookedStore(async (_k, n) => {
      // the third segment is stored, then the step fails before its write-back
      if (n === 3) throw new Error('write-back lost')
    })
    const c = await createTestContext({ dialect, storage: h.storage })
    await seedMany(c.db)
    await setBackup(c, { enabled: false })
    const job = await newJob(c)
    let failures = 0
    for (let i = 0; i < 100; i++) {
      const before = (await jobRow(c, job.id)).failures
      const r = await backupTick(c.deps, { budget: { rows: 50 } })
      if ((await jobRow(c, job.id)).failures > before) failures++
      if (r.done) break
    }
    const row = await jobRow(c, job.id)
    expect(row).toMatchObject({ status: 'done', failures: 0 })
    expect(failures).toBe(1)
    const segments: Uint8Array[] = []
    for (let i = 0; i < row.segments; i++) {
      const obj = await c.deps.storage.get(segmentKey(job.id, i))
      segments.push(new Uint8Array(await new Response(obj?.body).arrayBuffer()))
    }
    expect([...h.keys].sort()).toEqual(
      Array.from({ length: row.segments }, (_, i) => segmentKey(job.id, i)),
    )
    const lines = tableLines(await readArchive(segments))
    const dump = await canonicalDump(c.db)
    for (const t of BACKUP_TABLES) {
      const got = lines[t.name] ?? []
      expect(new Set(got).size, t.name).toBe(got.length)
      expect([...got].sort(), t.name).toEqual(dump[t.name])
    }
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
