import { PRESENCE_TTL_MS, type PresenceDto, type PresenceMode } from '@sub2api-ticket/shared'
import type { AppDeps } from '../deps'
import { findVisible, type Viewer } from './tickets'

/**
 * "Currently handling" marks. Clients report every 15 s; a mark counts for `PRESENCE_TTL_MS` after
 * its last report. `since` is the time of that last report. Hidden tickets are 404 like everywhere.
 */

/** Records the viewer's mark and returns the other active viewers. */
export async function touchPresence(
  deps: AppDeps,
  viewer: Viewer,
  number: number,
  mode: PresenceMode,
): Promise<PresenceDto> {
  const row = await findVisible(deps, viewer, number)
  const now = deps.now()
  await deps.db
    .insertInto('ticketPresence')
    .values({ ticketId: row.id, userId: viewer.user.id, mode, updatedAt: now })
    .onConflict((oc) => oc.columns(['ticketId', 'userId']).doUpdateSet({ mode, updatedAt: now }))
    .execute()
  const rows = await deps.db
    .selectFrom('ticketPresence as p')
    .innerJoin('users as u', 'u.id', 'p.userId')
    .select([
      'p.userId as userId',
      'u.username as username',
      'u.email as email',
      'p.mode as mode',
      'p.updatedAt as since',
    ])
    .where('p.ticketId', '=', row.id)
    .where('p.userId', '!=', viewer.user.id)
    .where('p.updatedAt', '>', now - PRESENCE_TTL_MS)
    .orderBy('p.updatedAt')
    .orderBy('p.userId')
    .execute()
  return {
    others: rows.map((r) => ({
      userId: r.userId,
      name: r.username || r.email,
      mode: r.mode as PresenceMode,
      since: r.since,
    })),
  }
}

/** Removes the viewer's own mark. */
export async function clearPresence(deps: AppDeps, viewer: Viewer, number: number): Promise<void> {
  const row = await findVisible(deps, viewer, number)
  await deps.db
    .deleteFrom('ticketPresence')
    .where('ticketId', '=', row.id)
    .where('userId', '=', viewer.user.id)
    .execute()
}

/** Deletes expired marks (run by the 5-minute cron). */
export async function purgePresence(deps: AppDeps): Promise<{ deleted: number }> {
  const res = await deps.db
    .deleteFrom('ticketPresence')
    .where('updatedAt', '<=', deps.now() - PRESENCE_TTL_MS)
    .executeTakeFirst()
  return { deleted: Number(res.numDeletedRows) }
}
