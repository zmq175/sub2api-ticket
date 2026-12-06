import type { RequesterPrefsDto, Role, StaffPrefsDto } from '@sub2api-ticket/shared'
import { z } from 'zod'
import { chunks } from '../db/chunks'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import type { UserRow } from './users'

/** Every per-user switch, whichever role it belongs to. A missing key means "on". */
export interface AllPrefs extends StaffPrefsDto, RequesterPrefsDto {}

const DEFAULTS: AllPrefs = { newTicket: true, assigned: true, userReply: true, replies: true }
const KEYS = Object.keys(DEFAULTS) as (keyof AllPrefs)[]

const StaffPrefsPut = z.strictObject({
  newTicket: z.boolean().optional(),
  assigned: z.boolean().optional(),
  userReply: z.boolean().optional(),
})
const RequesterPrefsPut = z.strictObject({ replies: z.boolean().optional() })

/** Stored JSON merged over the defaults; unknown keys and non-boolean values are ignored. */
function parsePrefs(json: string | null | undefined): AllPrefs {
  const out = { ...DEFAULTS }
  if (!json) return out
  let stored: unknown
  try {
    stored = JSON.parse(json)
  } catch {
    return out
  }
  if (!stored || typeof stored !== 'object') return out
  for (const k of KEYS) {
    const v = (stored as Record<string, unknown>)[k]
    if (typeof v === 'boolean') out[k] = v
  }
  return out
}

function toDto(p: AllPrefs, role: Role): StaffPrefsDto | RequesterPrefsDto {
  return role === 'user'
    ? { replies: p.replies }
    : { newTicket: p.newTicket, assigned: p.assigned, userReply: p.userReply }
}

async function readAll(db: Db, userId: string): Promise<AllPrefs> {
  const row = await db
    .selectFrom('notificationPrefs')
    .select('prefsJson')
    .where('userId', '=', userId)
    .executeTakeFirst()
  return parsePrefs(row?.prefsJson)
}

/** All switches for each id (defaults for users who never saved any). D1-safe chunked lookup. */
export async function prefsByUser(db: Db, ids: string[]): Promise<Map<string, AllPrefs>> {
  const unique = [...new Set(ids)]
  const rows = (
    await Promise.all(
      chunks(unique).map((part) =>
        db
          .selectFrom('notificationPrefs')
          .select(['userId', 'prefsJson'])
          .where('userId', 'in', part)
          .execute(),
      ),
    )
  ).flat()
  const stored = new Map(rows.map((r) => [r.userId, r.prefsJson]))
  return new Map(unique.map((id) => [id, parsePrefs(stored.get(id))]))
}

export async function getPrefs(
  db: Db,
  user: Pick<UserRow, 'id'>,
  role: Role,
): Promise<StaffPrefsDto | RequesterPrefsDto> {
  return toDto(await readAll(db, user.id), role)
}

/**
 * Partial update. Requesters may set `replies` only, staff `newTicket` / `assigned` / `userReply`
 * only; anything else is a ZodError (400 VALIDATION_FAILED). Keys of the other role are kept as stored.
 */
export async function putPrefs(
  deps: Pick<AppDeps, 'db' | 'now'>,
  user: Pick<UserRow, 'id'>,
  role: Role,
  body: unknown,
): Promise<StaffPrefsDto | RequesterPrefsDto> {
  const patch = role === 'user' ? RequesterPrefsPut.parse(body) : StaffPrefsPut.parse(body)
  const next: AllPrefs = { ...(await readAll(deps.db, user.id)) }
  for (const [k, v] of Object.entries(patch)) {
    if (typeof v === 'boolean') next[k as keyof AllPrefs] = v
  }
  const prefsJson = JSON.stringify(next)
  const now = deps.now()
  await deps.db
    .insertInto('notificationPrefs')
    .values({ userId: user.id, prefsJson, updatedAt: now })
    .onConflict((oc) => oc.column('userId').doUpdateSet({ prefsJson, updatedAt: now }))
    .execute()
  return toDto(next, role)
}
