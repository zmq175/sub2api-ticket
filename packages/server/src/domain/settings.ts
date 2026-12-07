import { AttachmentSettings } from '@sub2api-ticket/shared'
import type { CompiledQuery } from 'kysely'
import { atomic } from '../db/atomic'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { auditQuery } from './audit'
import type { UserRow } from './users'

const KEY = 'attachments'

/** Stored value, or defaults when unset or unparseable (a bad row must not break uploads). */
export async function getAttachmentSettings(db: Db): Promise<AttachmentSettings> {
  const row = await db
    .selectFrom('settings')
    .select('valueJson')
    .where('key', '=', KEY)
    .executeTakeFirst()
  if (row) {
    try {
      const parsed = AttachmentSettings.safeParse(JSON.parse(row.valueJson))
      if (parsed.success) return parsed.data
    } catch {
      // fall through to defaults
    }
  }
  return AttachmentSettings.parse({})
}

export async function putAttachmentSettings(
  deps: AppDeps,
  actor: UserRow,
  v: AttachmentSettings,
): Promise<AttachmentSettings> {
  const now = deps.now()
  const valueJson = JSON.stringify(v)
  await atomic(deps.db, deps.dialect, [
    deps.db
      .insertInto('settings')
      .values({ key: KEY, valueJson, updatedAt: now })
      .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt: now }))
      .compile(),
    auditQuery(
      deps.db,
      {
        actorId: actor.id,
        action: 'settings.update',
        targetType: 'settings',
        targetId: KEY,
        data: v,
      },
      now,
    ),
  ])
  return v
}

/**
 * Raw parsed JSON of several settings keys in one query. A missing key, or a row whose JSON does
 * not parse, is absent from the map; callers validate the values (a bad row means defaults).
 * Callers that must tell the two apart (a security setting fails closed) pass `unreadable`: the
 * keys whose row exists but does not parse are added to it.
 */
export async function readSettingsJson(
  db: Db,
  keys: string[],
  opts: { unreadable?: Set<string> } = {},
): Promise<Map<string, unknown>> {
  const rows = await db
    .selectFrom('settings')
    .select(['key', 'valueJson'])
    .where('key', 'in', keys)
    .execute()
  const out = new Map<string, unknown>()
  for (const r of rows) {
    try {
      out.set(r.key, JSON.parse(r.valueJson))
    } catch {
      // unparseable: treated as unset, unless the caller asked to know
      opts.unreadable?.add(r.key)
    }
  }
  return out
}

/** Upsert of one settings key, for an `atomic()` batch with its audit entry. */
export function settingWriteQuery(db: Db, key: string, value: unknown, now: number): CompiledQuery {
  const valueJson = JSON.stringify(value)
  return db
    .insertInto('settings')
    .values({ key, valueJson, updatedAt: now })
    .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt: now }))
    .compile()
}

/**
 * `{ ...defaults, ...stored }`, keeping each stored field only if `schema` (an object schema
 * without defaults) accepts it: one bad field (hand edit, older format) falls back alone.
 */
export function mergeFields<T extends object>(
  shape: { [K in keyof T]: { safeParse: (v: unknown) => { success: boolean } } },
  defaults: T,
  stored: unknown,
): T {
  const out = { ...defaults }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return out
  for (const k of Object.keys(defaults) as (keyof T)[]) {
    const v = (stored as Record<string, unknown>)[k as string]
    if (v !== undefined && shape[k].safeParse(v).success) out[k] = v as T[keyof T]
  }
  return out
}
