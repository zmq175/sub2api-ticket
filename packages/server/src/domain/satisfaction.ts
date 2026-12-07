import type { RatingBody, TicketRatingDto } from '@sub2api-ticket/shared'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { findVisible, type Viewer } from './tickets'

const RATABLE = ['resolved', 'closed'] as const

const alreadyRated = () => new AppError(409, 'ALREADY_RATED', 'This ticket has already been rated')
const notRatable = (status: string) =>
  new AppError(409, 'INVALID_TRANSITION', `Cannot rate a ${status} ticket`)

/**
 * The requester rates a resolved or closed ticket: 1–5 and an optional comment, once, never
 * changed. One guarded UPDATE (`rating IS NULL` and a ratable status), then a read-back to tell
 * which guard lost a race. `last_activity_at` moves (statistics find ratings through it);
 * `updated_at` does not, so concurrent ticket writes guarded on it are unaffected.
 */
export async function rateTicket(
  deps: AppDeps,
  actor: Viewer,
  number: number,
  body: RatingBody,
): Promise<{ rating: TicketRatingDto }> {
  const { db } = deps
  const row = await findVisible(deps, actor, number)
  if (row.requesterId !== actor.user.id) {
    throw new AppError(403, 'FORBIDDEN', 'Only the requester can rate this ticket')
  }
  if (row.rating !== null) throw alreadyRated()
  if (!(RATABLE as readonly string[]).includes(row.status)) throw notRatable(row.status)
  const now = deps.now()
  const comment = body.comment?.trim() ? body.comment : null
  await db
    .updateTable('tickets')
    .set({ rating: body.rating, ratingComment: comment, ratedAt: now, lastActivityAt: now })
    .where('id', '=', row.id)
    .where('rating', 'is', null)
    .where('status', 'in', RATABLE)
    .execute()
  const fresh = await db
    .selectFrom('tickets')
    .select(['status', 'rating', 'ratingComment', 'ratedAt'])
    .where('id', '=', row.id)
    .executeTakeFirstOrThrow()
  const landed =
    fresh.ratedAt !== null &&
    Number(fresh.ratedAt) === now &&
    Number(fresh.rating) === body.rating &&
    fresh.ratingComment === comment
  if (!landed) throw fresh.rating !== null ? alreadyRated() : notRatable(fresh.status)
  return { rating: { rating: body.rating, comment, at: now } }
}
