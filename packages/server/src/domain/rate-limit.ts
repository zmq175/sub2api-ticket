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
