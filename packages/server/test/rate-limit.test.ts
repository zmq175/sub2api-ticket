import { afterAll, describe, expect, test } from 'vitest'
import { checkRateLimit, consumeQuota, refundQuota } from '../src/domain/rate-limit'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

describe.each(dialectsUnderTest())('rate limits (%s)', (d) => {
  const HOUR = 3_600_000

  async function setup() {
    const ctx = await createTestContext({ dialect: d })
    const u = await loginAs(ctx, { id: 10, email: 'u@x.com' })
    const categoryId = await seedCategory(ctx)
    const create = () =>
      ctx.app.request('/api/tickets', {
        method: 'POST',
        headers: { authorization: `Bearer ${u.session}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 's', categoryId, body: 'b' }),
      })
    return { ...ctx, create }
  }

  test('checkRateLimit is a fixed window', async () => {
    const { db, deps } = await setup()
    const hit = () => checkRateLimit(db, deps.dialect, 'k', 2, 1000, deps.now())
    await hit()
    await hit()
    await expect(hit()).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED' })
  })

  test('6th create in an hour is 429, allowed again after the window', async () => {
    const { create, advance } = await setup()
    for (let i = 0; i < 5; i++) expect((await create()).status).toBe(201)
    const r = await create()
    expect(r.status).toBe(429)
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('RATE_LIMITED')
    advance(HOUR)
    expect((await create()).status).toBe(201)
  })

  test('11th open ticket is 409 TOO_MANY_OPEN', async () => {
    const { create, advance } = await setup()
    for (let i = 0; i < 10; i++) {
      expect((await create()).status).toBe(201)
      if (i === 4) advance(HOUR)
    }
    advance(HOUR)
    const r = await create()
    expect(r.status).toBe(409)
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('TOO_MANY_OPEN')
  })
})

describe.each(dialectsUnderTest())('rate limit amount (%s)', (d) => {
  test('amount accumulates within window', async () => {
    const { db, deps } = await createTestContext({ dialect: d })
    const hit = (amount: number, now = deps.now()) =>
      checkRateLimit(db, deps.dialect, 'bytes', 10_000_000_000, 1000, now, amount)
    await hit(6_000_000_000)
    await hit(4_000_000_000)
    await expect(hit(1)).rejects.toMatchObject({ status: 429 })
    // a new window restarts from `amount`
    await hit(10_000_000_000, deps.now() + 1000)
    await expect(hit(1, deps.now() + 1000)).rejects.toMatchObject({ status: 429 })
  })
})

describe.each(dialectsUnderTest())('quota (check before add) (%s)', (d) => {
  const count = async (db: Awaited<ReturnType<typeof createTestContext>>['db'], key: string) =>
    Number(
      (await db.selectFrom('rateLimits').select('count').where('key', '=', key).executeTakeFirst())
        ?.count ?? -1,
    )

  test('a rejected charge leaves the counter unchanged', async () => {
    const { db, deps } = await createTestContext({ dialect: d })
    const now = deps.now()
    expect(await consumeQuota(db, 'q', 10, 1000, now, 6)).toEqual({ windowStart: now })
    expect(await consumeQuota(db, 'q', 10, 1000, now, 5)).toBeNull()
    expect(await count(db, 'q')).toBe(6)
    expect(await consumeQuota(db, 'q', 10, 1000, now, 4)).toEqual({ windowStart: now })
    expect(await count(db, 'q')).toBe(10)
    expect(await consumeQuota(db, 'q', 10, 1000, now, 1)).toBeNull()
    // larger than the whole limit: rejected without creating a row
    expect(await consumeQuota(db, 'fresh', 10, 1000, now, 11)).toBeNull()
    expect(await count(db, 'fresh')).toBe(-1)
  })

  test('an expired window restarts from amount', async () => {
    const { db, deps } = await createTestContext({ dialect: d })
    const now = deps.now()
    await consumeQuota(db, 'q', 10, 1000, now, 10)
    expect(await consumeQuota(db, 'q', 10, 1000, now + 1000, 3)).toEqual({
      windowStart: now + 1000,
    })
    expect(await count(db, 'q')).toBe(3)
  })

  test('refund subtracts within the same window only, never below 0', async () => {
    const { db, deps } = await createTestContext({ dialect: d })
    const now = deps.now()
    const c = await consumeQuota(db, 'q', 10, 1000, now, 7)
    await refundQuota(db, 'q', c?.windowStart as number, 3)
    expect(await count(db, 'q')).toBe(4)
    await refundQuota(db, 'q', c?.windowStart as number, 9)
    expect(await count(db, 'q')).toBe(0)
    // a refund for an old window does not touch the new one
    await consumeQuota(db, 'q', 10, 1000, now + 1000, 5)
    await refundQuota(db, 'q', now, 5)
    expect(await count(db, 'q')).toBe(5)
  })

  test('large byte amounts (bigint on postgres)', async () => {
    const { db, deps } = await createTestContext({ dialect: d })
    const now = deps.now()
    const lim = 10 * 1024 * 1024 * 1024
    expect(await consumeQuota(db, 'b', lim, 1000, now, 6_000_000_000)).not.toBeNull()
    expect(await consumeQuota(db, 'b', lim, 1000, now, 6_000_000_000)).toBeNull()
    expect(await consumeQuota(db, 'b', lim, 1000, now, 4_000_000_000)).not.toBeNull()
    expect(await count(db, 'b')).toBe(10_000_000_000)
  })
})
