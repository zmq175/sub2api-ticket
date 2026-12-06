import { afterAll, afterEach, describe, expect, test, vi } from 'vitest'
import { purgeOrphanAttachments } from '../src/domain/attachments'
import { sweepRateLimits } from '../src/domain/rate-limit'
import { uuidv7 } from '../src/ids'
import { runScheduledJobs, startNodeScheduler } from '../src/jobs/scheduled'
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
    expect(await purgeOrphanAttachments(c.deps)).toEqual({ deleted: 1, failed: 0, skipped: 0 })
    expect(await rowExists(c, old.id)).toBe(false)
    expect(await objExists(c, old.key)).toBe(false)
    for (const a of [young, linked]) {
      expect(await rowExists(c, a.id)).toBe(true)
      expect(await objExists(c, a.key)).toBe(true)
    }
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
    expect(await purgeOrphanAttachments(c.deps)).toEqual({ deleted: 0, failed: 1, skipped: 0 })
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
    expect(res).toEqual({ deleted: 0, failed: 0, skipped: 1 })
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
    await runScheduledJobs(c.deps)
    expect(await c.db.selectFrom('rateLimits').selectAll().execute()).toEqual([])
    expect(c.logs.some((l) => l.includes('sweepRateLimits') && l.includes('"deleted":1'))).toBe(
      true,
    )
  })

  test('runScheduledJobs purges and logs the job', async () => {
    const c = await createTestContext({ dialect: d })
    const u = await loginAs(c, { id: 10, email: 'u@x.com' })
    const old = await seed(c, u.userId, 49)
    await runScheduledJobs(c.deps)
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
      runScheduledJobs(c.deps, [
        {
          name: 'bad',
          run: async () => {
            throw new Error('nope')
          },
        },
        {
          name: 'good',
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
    await runScheduledJobs(c.deps)
    expect(await rowExists(c, old.id)).toBe(false)
  })

  test('node scheduler runs after 60s, never overlaps, and stops', async () => {
    vi.useFakeTimers()
    const c = await createTestContext({ dialect: 'sqlite' })
    let calls = 0
    let release!: () => void
    const run = vi.fn(async () => {
      calls++
      await new Promise<void>((r) => {
        release = r
      })
    })
    const s = startNodeScheduler(c.deps, 1000, run)
    await vi.advanceTimersByTimeAsync(59_000)
    expect(calls).toBe(0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(5_000) // still running: no re-entry
    expect(calls).toBe(1)
    release()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls).toBe(2)
    release()
    s.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toBe(2)
  })
})
