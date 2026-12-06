import { AttachmentSettings } from '@sub2api-ticket/shared'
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
