import { sql } from 'kysely'
import type { Db, Dialect } from '../db/schema'
import { AppError } from '../errors'

/**
 * Fixed-window counter: one atomic upsert-and-return, so concurrent callers cannot undercount.
 * Rejected attempts still count toward the window. `amount` lets callers meter bytes, not just hits.
 */
export async function checkRateLimit(
  db: Db,
  _dialect: Dialect,
  key: string,
  limit: number,
  windowMs: number,
  now: number,
  amount = 1,
): Promise<void> {
  const expired = sql`rate_limits.window_start <= ${now - windowMs}`
  const row = await db
    .insertInto('rateLimits')
    .values({ key, windowStart: now, count: amount })
    .onConflict((oc) =>
      oc.column('key').doUpdateSet({
        windowStart: sql`case when ${expired} then ${now} else rate_limits.window_start end`,
        count: sql`case when ${expired} then ${amount} else rate_limits.count + ${amount} end`,
      }),
    )
    .returning('count')
    .executeTakeFirstOrThrow()
  if (Number(row.count) > limit) {
    throw new AppError(429, 'RATE_LIMITED', 'Too many requests, please try again later')
  }
}

/**
 * Check-before-add quota: charges `amount` only if it still fits (`count + amount <= limit`, or
 * the window expired), in one upsert. Rejected attempts leave the counter untouched.
 * Returns the charged window (for `refundQuota`), or null when the charge does not fit.
 */
export async function consumeQuota(
  db: Db,
  key: string,
  limit: number,
  windowMs: number,
  now: number,
  amount = 1,
): Promise<{ windowStart: number } | null> {
  if (amount > limit) return null
  const expired = sql<boolean>`rate_limits.window_start <= ${now - windowMs}`
  const row = await db
    .insertInto('rateLimits')
    .values({ key, windowStart: now, count: amount })
    .onConflict((oc) =>
      oc
        .column('key')
        .doUpdateSet({
          windowStart: sql`case when ${expired} then ${now} else rate_limits.window_start end`,
          count: sql`case when ${expired} then ${amount} else rate_limits.count + ${amount} end`,
        })
        .where(sql<boolean>`${expired} or rate_limits.count + ${amount} <= ${limit}`),
    )
    .returning('windowStart')
    .executeTakeFirst()
  return row ? { windowStart: Number(row.windowStart) } : null
}

/** Gives back a charge made by `consumeQuota` (same window only; never below 0). */
export async function refundQuota(
  db: Db,
  key: string,
  windowStart: number,
  amount: number,
): Promise<void> {
  await db
    .updateTable('rateLimits')
    .set({
      count: sql`case when rate_limits.count > ${amount} then rate_limits.count - ${amount} else 0 end`,
    })
    .where('key', '=', key)
    .where('windowStart', '=', windowStart)
    .execute()
}
