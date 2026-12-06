import { afterAll, describe, expect, test } from 'vitest'
import { checkRateLimit } from '../src/domain/rate-limit'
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
