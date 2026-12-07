import { afterAll, afterEach, describe, expect, test, vi } from 'vitest'
import { purgeOrphanAttachments } from '../src/domain/attachments'
import { sweepRateLimits } from '../src/domain/rate-limit'
import { parseEnv } from '../src/env'
import { uuidv7 } from '../src/ids'
import {
  firstTickOfHour,
  jobs,
  jobsForCron,
  runScheduledJobs,
  startNodeScheduler,
} from '../src/jobs/scheduled'
import { createMemoryStore } from '../src/storage/memory'
import type { BlobStore } from '../src/storage/types'
import {
  closeAll,
  createTestContext,
  dialectsUnderTest,
  loginAs,
  seedCategory,
  type TestContext,
} from './helpers'

afterAll(closeAll)
afterEach(() => vi.useRealTimers())

const HOUR = 3600 * 1000
const MINUTE = 60_000
const bytes = new Uint8Array([1, 2, 3])

async function seed(
  c: TestContext,
  userId: string,
  ageHours: number,
  session?: string,
): Promise<{ id: string; key: string }> {
  const id = uuidv7()
  const key = `att/2026/01/${id}`
  await c.deps.storage.put(key, bytes, 'image/png')
  await c.db
    .insertInto('attachments')
    .values({
      id,
      uploaderId: userId,
      ticketId: null,
      messageId: null,
      storageKey: key,
      mime: 'image/png',
      size: 3,
      width: 1,
      height: 1,
      filename: null,
      createdAt: c.deps.now() - ageHours * HOUR,
      linkedAt: null,
    })
    .execute()
  if (session) {
    // Real flow: a ticket whose first message links the attachment.
    const r = await c.app.request('/api/tickets', {
      method: 'POST',
      headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        subject: 'Help',
        categoryId: await seedCategory(c),
        body: 'b',
        attachmentIds: [id],
      }),
    })
    expect(r.status).toBe(201)
  }
  return { id, key }
}

const rowExists = async (c: TestContext, id: string) =>
  (await c.db.selectFrom('attachments').select('id').where('id', '=', id).executeTakeFirst()) !==
  undefined
const objExists = async (c: TestContext, key: string) => (await c.deps.storage.get(key)) !== null

describe.each(dialectsUnderTest())('orphan attachment purge (%s)', (d) => {
  test('purges only unreferenced uploads older than 48h', async () => {
    const c = await createTestContext({ dialect: d })
    const u = await loginAs(c, { id: 10, email: 'u@x.com' })
    const young = await seed(c, u.userId, 47)
    const old = await seed(c, u.userId, 49)
    const linked = await seed(c, u.userId, 49, u.session)
    expect(await purgeOrphanAttachments(c.deps)).toEqual({
      deleted: 1,
      failed: 0,
      skipped: 0,
      storageDown: 0,
    })
    expect(await rowExists(c, old.id)).toBe(false)
    expect(await objExists(c, old.key)).toBe(false)
    for (const a of [young, linked]) {
      expect(await rowExists(c, a.id)).toBe(true)
      expect(await objExists(c, a.key)).toBe(true)
    }
  })

  test('an orphan row pointing at a backup segment is dropped without touching storage', async () => {
    const mem = createMemoryStore()
    const calls: string[] = []
    const store: BlobStore = {
      kind: mem.kind,
      put: (...a) => mem.put(...a),
      get: (k) => mem.get(k),
      check: () => mem.check(),
      delete: async (k) => {
        calls.push(k)
        return mem.delete(k)
      },
    }
    const c = await createTestContext({ dialect: d, storage: store })
    const u = await loginAs(c, { id: 10, email: 'u@x.com' })
    const old = await seed(c, u.userId, 49)
    const segment = 'backups/0190a5c0-0000-7000-8000-000000000001/00000.part'
    await mem.put(segment, bytes, 'application/octet-stream')
    await c.db
      .updateTable('attachments')
      .set({ storageKey: segment })
      .where('id', '=', old.id)
      .execute()
    expect(await purgeOrphanAttachments(c.deps)).toEqual({
      deleted: 0,
      failed: 1,
      skipped: 0,
      storageDown: 0,
    })
    expect(calls).toEqual([])
    expect(await mem.get(segment)).not.toBeNull()
    // The row is gone, so it cannot block later purges.
    expect(await rowExists(c, old.id)).toBe(false)
    expect(
      c.logs.some((l) => l.includes('non-attachment storage key') && l.includes(segment)),
    ).toBe(true)
  })

  test('storage delete failure leaves no row, logs the key, counts failed', async () => {
    const mem = createMemoryStore()
    const store: BlobStore = {
      kind: mem.kind,
      put: (...a) => mem.put(...a),
      get: (k) => mem.get(k),
      check: () => mem.check(),
      delete: async () => {
        throw new Error('boom')
      },
    }
    const c = await createTestContext({ dialect: d, storage: store })
    const u = await loginAs(c, { id: 10, email: 'u@x.com' })
    const old = await seed(c, u.userId, 49)
    expect(await purgeOrphanAttachments(c.deps)).toEqual({
      deleted: 0,
      failed: 1,
      skipped: 0,
      storageDown: 0,
    })
    expect(await rowExists(c, old.id)).toBe(false)
    expect(
      c.logs.some((l) => l.includes('orphan blob left after purge') && l.includes(old.key)),
    ).toBe(true)
  })

  test('linked between select and delete keeps the object and counts skipped', async () => {
    const c = await createTestContext({ dialect: d })
    const u = await loginAs(c, { id: 10, email: 'u@x.com' })
    const race = await seed(c, u.userId, 49)
    const res = await purgeOrphanAttachments(
      c.deps,
      {},
      {
        afterSelect: async () => {
          const r = await c.app.request('/api/tickets', {
            method: 'POST',
            headers: { authorization: `Bearer ${u.session}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              subject: 'Help',
              categoryId: await seedCategory(c),
              body: 'b',
              attachmentIds: [race.id],
            }),
          })
          expect(r.status).toBe(201)
        },
      },
    )
    expect(res).toEqual({ deleted: 0, failed: 0, skipped: 1, storageDown: 0 })
    expect(await objExists(c, race.key)).toBe(true)
    const row = await c.db
      .selectFrom('attachments')
      .select('messageId')
      .where('id', '=', race.id)
      .executeTakeFirstOrThrow()
    expect(row.messageId).not.toBeNull()
  })

  test('respects batch size, oldest first', async () => {
    const c = await createTestContext({ dialect: d })
    const u = await loginAs(c, { id: 10, email: 'u@x.com' })
    const a = await seed(c, u.userId, 60)
    const b = await seed(c, u.userId, 50)
    expect(await purgeOrphanAttachments(c.deps, { batch: 1 })).toEqual({
      deleted: 1,
      failed: 0,
      skipped: 0,
      storageDown: 0,
    })
    expect(await rowExists(c, a.id)).toBe(false)
    expect(await rowExists(c, b.id)).toBe(true)
  })

  test('sweepRateLimits removes ended windows, keeps live ones, in bounded batches', async () => {
    const c = await createTestContext({ dialect: d })
    const now = c.deps.now()
    const DAY = 24 * HOUR
    const rows = [
      { key: 'old-1', windowStart: now - DAY - 1, count: 3 },
      { key: 'old-2', windowStart: now - 3 * DAY, count: 1 },
      { key: 'edge', windowStart: now - DAY, count: 1 }, // ended exactly now
      { key: 'live-day', windowStart: now - DAY + 1, count: 1 }, // a daily quota still running
      { key: 'live-min', windowStart: now - 1000, count: 30 },
    ]
    await c.db.insertInto('rateLimits').values(rows).execute()
    expect(await sweepRateLimits(c.db, now, 2)).toEqual({ deleted: 3 })
    const left = await c.db.selectFrom('rateLimits').select('key').orderBy('key').execute()
    expect(left.map((r) => r.key)).toEqual(['live-day', 'live-min'])

    // never more than batchSize * maxBatches per run
    await c.db
      .insertInto('rateLimits')
      .values(Array.from({ length: 7 }, (_, i) => ({ key: `x${i}`, windowStart: 0, count: 1 })))
      .execute()
    expect(await sweepRateLimits(c.db, now, 2, 3)).toEqual({ deleted: 6 })
    expect(await sweepRateLimits(c.db, now, 2, 3)).toEqual({ deleted: 1 })
  })

  test('the default job list sweeps rate_limits', async () => {
    const c = await createTestContext({ dialect: d })
    await c.db.insertInto('rateLimits').values({ key: 'k', windowStart: 0, count: 1 }).execute()
    await runScheduledJobs(c.deps, 0)
    expect(await c.db.selectFrom('rateLimits').selectAll().execute()).toEqual([])
    expect(c.logs.some((l) => l.includes('sweepRateLimits') && l.includes('"deleted":1'))).toBe(
      true,
    )
  })

  test('runScheduledJobs purges and logs the job', async () => {
    const c = await createTestContext({ dialect: d })
    const u = await loginAs(c, { id: 10, email: 'u@x.com' })
    const old = await seed(c, u.userId, 49)
    await runScheduledJobs(c.deps, 0)
    expect(await rowExists(c, old.id)).toBe(false)
    expect(
      c.logs.some((l) => l.includes('purgeOrphanAttachments') && l.includes('"deleted":1')),
    ).toBe(true)
  })
})

describe('scheduled jobs', () => {
  test('one failing job does not stop others', async () => {
    const c = await createTestContext({ dialect: 'sqlite' })
    const u = await loginAs(c, { id: 10, email: 'u@x.com' })
    const old = await seed(c, u.userId, 49)
    const ran: string[] = []
    await expect(
      runScheduledJobs(c.deps, 0, [
        {
          name: 'bad',
          everyMinutes: 1,
          run: async () => {
            throw new Error('nope')
          },
        },
        {
          name: 'good',
          everyMinutes: 1,
          run: async () => {
            ran.push('good')
            return {}
          },
        },
      ]),
    ).resolves.toBeUndefined()
    expect(ran).toEqual(['good'])
    expect(c.logs.some((l) => l.includes('"level":"error"') && l.includes('bad'))).toBe(true)
    // default registry (with the purge) still runs on its own
    await runScheduledJobs(c.deps, 0)
    expect(await rowExists(c, old.id)).toBe(false)
  })

  test('scheduler runs minute jobs every tick and purge every 15th', async () => {
    const c = await createTestContext({ dialect: 'sqlite' })
    const ran: string[] = []
    const job = (name: string, everyMinutes: number) => ({
      name,
      everyMinutes,
      run: async () => {
        ran.push(name)
        return {}
      },
    })
    const list = [job('coalesce', 1), job('deliver', 1), job('purge', 15)]
    const base = 1_933_334 * 15 * MINUTE // a multiple of 15 minutes (2025-02-14)
    const perMinute: string[][] = []
    for (let m = 0; m < 31; m++) {
      ran.length = 0
      // any time inside the minute counts as that minute
      await runScheduledJobs(c.deps, base + m * MINUTE + 59_999, list)
      perMinute.push([...ran])
    }
    for (const [m, names] of perMinute.entries()) {
      expect(names).toEqual(
        m % 15 === 0 ? ['coalesce', 'deliver', 'purge'] : ['coalesce', 'deliver'],
      )
    }
    // the default registry: automation every 5 minutes (first, so its mail goes out in the same
    // tick), mail every minute (coalesce before deliver), cleanup every 15
    expect(jobs.map((j) => [j.name, j.everyMinutes])).toEqual([
      ['slaWarnings', 5],
      ['autoResolve', 5],
      ['autoClose', 5],
      ['purgePresence', 5],
      ['coalesceNotifications', 1],
      ['deliverOutbox', 1],
      ['purgeOrphanAttachments', 15],
      ['sweepRateLimits', 15],
      ['purgeRetention', 5],
      ['backupTick', 5],
    ])
  })

  test('workers crons split the jobs: minute → mail, 5-minute → automation, 15-minute → cleanup', () => {
    expect(jobsForCron('* * * * *')?.map((j) => j.name)).toEqual([
      'coalesceNotifications',
      'deliverOutbox',
    ])
    expect(jobsForCron('*/15 * * * *')?.map((j) => j.name)).toEqual([
      'purgeOrphanAttachments',
      'sweepRateLimits',
    ])
    expect(jobsForCron('*/5 * * * *')?.map((j) => j.name)).toEqual([
      'slaWarnings',
      'autoResolve',
      'autoClose',
      'purgePresence',
      'purgeRetention',
      'backupTick',
    ])
    expect(jobsForCron('0 * * * *')).toBeNull()
  })

  test('node scheduler at 60s ticks uses the wall clock minute', async () => {
    vi.useFakeTimers()
    const c = await createTestContext({ dialect: 'sqlite' })
    const ats: number[] = []
    const s = startNodeScheduler(c.deps, 60_000, async (_d, at) => {
      ats.push(at)
    })
    await vi.advanceTimersByTimeAsync(59_000)
    expect(ats).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000)
    c.advance(60_000)
    await vi.advanceTimersByTimeAsync(60_000)
    s.stop()
    expect(ats).toEqual([c.deps.now() - 60_000, c.deps.now()])
  })

  test('node scheduler with a short interval counts ticks as minutes, never overlaps, stops', async () => {
    vi.useFakeTimers()
    const c = await createTestContext({ dialect: 'sqlite' })
    const ats: number[] = []
    let release!: () => void
    const run = vi.fn(async (_d: unknown, at: number) => {
      ats.push(at)
      await new Promise<void>((r) => {
        release = r
      })
    })
    const s = startNodeScheduler(c.deps, 1000, run)
    await vi.advanceTimersByTimeAsync(999)
    expect(ats).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(ats).toEqual([0])
    await vi.advanceTimersByTimeAsync(5_000) // still running: no re-entry
    expect(ats).toEqual([0])
    release()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ats).toEqual([0, MINUTE])
    release()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(ats).toEqual([0, MINUTE, 2 * MINUTE])
    release()
    s.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ats).toHaveLength(3)
  })

  test('retention runs once an hour on Node: the first 5-minute tick of each hour', async () => {
    vi.useFakeTimers()
    const c = await createTestContext({ dialect: 'sqlite' })
    const retentionOnly = jobs.filter((j) => j.name === 'purgeRetention')
    // the e2e-style short interval: tick n is minute n
    const s = startNodeScheduler(c.deps, 1000, (d, at) => runScheduledJobs(d, at, retentionOnly))
    await vi.advanceTimersByTimeAsync(1000 * 61)
    s.stop()
    const runs = c.logs
      .map((l) => JSON.parse(l) as { msg: string; data?: Record<string, unknown> })
      .filter((r) => r.msg === 'scheduled job finished' && r.data?.job === 'purgeRetention')
    // ticks 0, 5, …, 60 are due for a 5-minute job; only minutes 0 and 60 do the work
    expect(runs).toHaveLength(13)
    expect(runs.filter((r) => r.data?.skipped === 1)).toHaveLength(11)
    expect(runs.filter((r) => 'events' in (r.data ?? {}))).toHaveLength(2)
    // the wall-clock path: minute 0–4 of a UTC hour only
    expect(firstTickOfHour(Date.UTC(2026, 11, 8, 3, 0))).toBe(true)
    expect(firstTickOfHour(Date.UTC(2026, 11, 8, 3, 4, 59, 999))).toBe(true)
    expect(firstTickOfHour(Date.UTC(2026, 11, 8, 3, 5))).toBe(false)
    expect(firstTickOfHour(Date.UTC(2026, 11, 8, 3, 55))).toBe(false)
  })

  test('SCHEDULER_INTERVAL_MS defaults to 60000 and is bounded', () => {
    const base = {
      SUB2API_BASE_URL: 'https://s.test',
      PUBLIC_URL: 'https://t.test',
      APP_SECRET: 'x'.repeat(32),
      DB_DRIVER: 'sqlite',
    }
    expect(parseEnv(base).SCHEDULER_INTERVAL_MS).toBe(60_000)
    expect(parseEnv({ ...base, SCHEDULER_INTERVAL_MS: '1000' }).SCHEDULER_INTERVAL_MS).toBe(1000)
    expect(() => parseEnv({ ...base, SCHEDULER_INTERVAL_MS: '999' })).toThrow(
      'SCHEDULER_INTERVAL_MS',
    )
    expect(() => parseEnv({ ...base, SCHEDULER_INTERVAL_MS: '3600001' })).toThrow(
      'SCHEDULER_INTERVAL_MS',
    )
  })
})
