// Email link generation (P4): `links = { generation }`, default 0. Link codes are MACed with a key
// derived for the current generation and link sessions carry it (`scp.g`), so raising it
// invalidates every issued code and every existing link session at once (true revocation; the
// P3 switch `linksEnabled` only pauses, see ruling R10).
import { sql } from 'kysely'
import { z } from 'zod'
import { atomic } from '../db/atomic'
import type { AppDeps } from '../deps'
import { uuidv7 } from '../ids'
import { guardedAuditQuery } from './audit'
import { parseNotificationSettings } from './email-settings'
import { readSettingsJson } from './settings'
import { LINKS_KEY, NOTIFICATIONS_KEY } from './settings-keys'

const Generation = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1)

/** The generation in a stored `links` value (raw JSON); 0 when unset or unreadable. */
export function linkGenerationOf(stored: unknown): number {
  if (!stored || typeof stored !== 'object') return 0
  const g = Generation.safeParse((stored as { generation?: unknown }).generation)
  return g.success ? g.data : 0
}

export interface LinkAccess {
  /** P3 switch (`email.notifications.linksEnabled`). */
  enabled: boolean
  generation: number
}

/**
 * What a link exchange or a link session needs, in one query over two small rows (the
 * notification settings and `links`; never the `general` row with its logo).
 */
export async function getLinkAccess(deps: Pick<AppDeps, 'db' | 'env'>): Promise<LinkAccess> {
  const rows = await readSettingsJson(deps.db, [NOTIFICATIONS_KEY, LINKS_KEY])
  return {
    enabled: parseNotificationSettings(rows.get(NOTIFICATIONS_KEY), deps.env).linksEnabled,
    generation: linkGenerationOf(rows.get(LINKS_KEY)),
  }
}

const MAX_ATTEMPTS = 5

/**
 * Raises the generation by one and audits `links.revoke { generation }`. The write is guarded on
 * the value it read (compare-and-set), so two concurrent revocations give two increments; a lost
 * race reads again. Queries per attempt: read, batch (write + guarded audit), landing check.
 */
export async function revokeLinks(deps: AppDeps, actorId: string): Promise<{ generation: number }> {
  const { db } = deps
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const row = await db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', LINKS_KEY)
      .executeTakeFirst()
    let current: unknown
    try {
      current = row ? JSON.parse(row.valueJson) : undefined
    } catch {
      current = undefined
    }
    const generation = linkGenerationOf(current) + 1
    const valueJson = JSON.stringify({ generation })
    const now = deps.now()
    const auditId = uuidv7()
    const write = row
      ? db
          .updateTable('settings')
          .set({ valueJson, updatedAt: now })
          .where('key', '=', LINKS_KEY)
          .where('valueJson', '=', row.valueJson)
          .compile()
      : db
          .insertInto('settings')
          .values({ key: LINKS_KEY, valueJson, updatedAt: now })
          .onConflict((oc) => oc.column('key').doNothing())
          .compile()
    await atomic(db, deps.dialect, [
      write,
      guardedAuditQuery(
        db,
        {
          actorId,
          action: 'links.revoke',
          targetType: 'settings',
          targetId: LINKS_KEY,
          data: { generation },
        },
        now,
        sql`exists (select 1 from settings where key = cast(${LINKS_KEY} as text)
          and value_json = cast(${valueJson} as text) and updated_at = cast(${now} as bigint))`,
        auditId,
      ),
    ])
    const landed = await db
      .selectFrom('auditLogs')
      .select('id')
      .where('id', '=', auditId)
      .executeTakeFirst()
    if (landed) return { generation }
  }
  throw new Error('links.revoke: lost the compare-and-set race repeatedly')
}
