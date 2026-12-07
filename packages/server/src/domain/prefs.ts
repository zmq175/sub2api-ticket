import type { RequesterPrefsDto, Role, StaffPrefsDto } from '@sub2api-ticket/shared'
import { z } from 'zod'
import { chunks } from '../db/chunks'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import type { UserRow } from './users'

/** Every per-user switch, whichever role it belongs to. A missing key means "on". */
export interface AllPrefs extends StaffPrefsDto, RequesterPrefsDto {}

const DEFAULTS: AllPrefs = {
  newTicket: true,
  assigned: true,
  userReply: true,
  replies: true,
  slaWarning: true,
}
const KEYS = Object.keys(DEFAULTS) as (keyof AllPrefs)[]

/** Every switch on: what a user who never saved any has. */
export const defaultPrefs = (): AllPrefs => ({ ...DEFAULTS })

/** Staff also file tickets of their own, so `replies` is theirs to switch too. */
const StaffPrefsPut = z.strictObject({
  newTicket: z.boolean().optional(),
  assigned: z.boolean().optional(),
  userReply: z.boolean().optional(),
  replies: z.boolean().optional(),
  slaWarning: z.boolean().optional(),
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

/** Every switch, in the staff DTO's shape (the team list's read-only overview uses it too). */
export function staffPrefs(p: AllPrefs): StaffPrefsDto {
  return {
    newTicket: p.newTicket,
    assigned: p.assigned,
    userReply: p.userReply,
    replies: p.replies,
    slaWarning: p.slaWarning,
  }
}

function toDto(p: AllPrefs, role: Role): StaffPrefsDto | RequesterPrefsDto {
  return role === 'user' ? { replies: p.replies } : staffPrefs(p)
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
 * Partial update. Requesters may set `replies` only, staff every switch; anything else is a
 * ZodError (400 VALIDATION_FAILED). Keys not in the body keep their stored value.
 */
export async function putPrefs(
  deps: Pick<AppDeps, 'db' | 'now'>,
  user: Pick<UserRow, 'id'>,
  role: Role,
  body: unknown,
): Promise<StaffPrefsDto | RequesterPrefsDto> {
  const patch = role === 'user' ? RequesterPrefsPut.parse(body) : StaffPrefsPut.parse(body)
  return toDto(await mergePrefs(deps, user.id, patch), role)
}

/** Read-merge-write of the stored switches; keys not in `patch` keep their stored value. */
async function mergePrefs(
  deps: Pick<AppDeps, 'db' | 'now'>,
  userId: string,
  patch: Partial<AllPrefs>,
): Promise<AllPrefs> {
  const next: AllPrefs = { ...(await readAll(deps.db, userId)) }
  for (const [k, v] of Object.entries(patch)) {
    if (typeof v === 'boolean') next[k as keyof AllPrefs] = v
  }
  const prefsJson = JSON.stringify(next)
  const now = deps.now()
  await deps.db
    .insertInto('notificationPrefs')
    .values({ userId, prefsJson, updatedAt: now })
    .onConflict((oc) => oc.column('userId').doUpdateSet({ prefsJson, updatedAt: now }))
    .execute()
  return next
}

/**
 * Sets one switch regardless of the user's current role (used by signed unsubscribe tokens).
 * Storage holds every key for every user, so a `replies` switch for a staff member (who can
 * also be a requester) or a staff switch for a demoted agent is stored and honoured as-is.
 * Returns false, writing nothing, when the user does not exist.
 */
export async function setPref(
  deps: Pick<AppDeps, 'db' | 'now'>,
  userId: string,
  key: keyof AllPrefs,
  value: boolean,
): Promise<boolean> {
  const user = await deps.db
    .selectFrom('users')
    .select('id')
    .where('id', '=', userId)
    .executeTakeFirst()
  if (!user) return false
  await mergePrefs(deps, userId, { [key]: value })
  return true
}
