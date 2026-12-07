// Email link generation (P4): `links = { generation, nonce }`, default 0. Link codes are MACed
// with a key derived for the current generation, link sessions carry it (`scp.g`) and attachment
// URLs are signed for it (`g`), so raising it invalidates every issued code, every existing link
// session and every attachment URL at once (true revocation; the P3 switch `linksEnabled` only
// pauses, see ruling R10). A row that exists but cannot be read fails closed (P5).
import { sql } from 'kysely'
import { z } from 'zod'
import { atomic } from '../db/atomic'
import type { AppDeps } from '../deps'
import { shouldLog } from '../logging/logger'
import { guardedAuditQuery } from './audit'
import { parseNotificationSettings } from './email-settings'
import { readSettingsJson } from './settings'
import { LINKS_KEY, NOTIFICATIONS_KEY } from './settings-keys'

const Generation = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1)

/**
 * The generation in a stored `links` value (parsed JSON; `undefined` when there is no row): 0 when
 * unset, null when the row exists but holds no valid generation (unparseable JSON is passed as
 * null by the readers below). Callers fail closed on null: no link code verifies, no link session
 * or attachment URL is accepted, until an admin revokes links (which repairs the row).
 */
export function linkGenerationOf(stored: unknown): number | null {
  if (stored === undefined) return 0
  if (!stored || typeof stored !== 'object') return null
  const g = Generation.safeParse((stored as { generation?: unknown }).generation)
  return g.success ? g.data : null
}

/**
 * The generation from rows read with `readSettingsJson(…, { unreadable })`; logs a broken row at
 * most once an hour (it is checked on every link request).
 */
export function linkGenerationFrom(
  deps: Pick<AppDeps, 'logger' | 'now'>,
  rows: Map<string, unknown>,
  unreadable: Set<string>,
): number | null {
  const g = linkGenerationOf(unreadable.has(LINKS_KEY) ? null : rows.get(LINKS_KEY))
  if (g === null && shouldLog(deps.logger, 'links-unreadable', deps.now())) {
    deps.logger.error(
      'links setting is unreadable: email links, link sessions and attachment URLs are refused until an admin revokes links',
    )
  }
  return g
}

export interface LinkAccess {
  /** P3 switch (`email.notifications.linksEnabled`). */
  enabled: boolean
  /** null: the stored generation is unreadable (fail closed). */
  generation: number | null
}

/**
 * What a link exchange, a link session or a signed attachment URL needs, in one query over two
 * small rows (the notification settings and `links`; never the `general` row with its logo).
 */
export async function getLinkAccess(
  deps: Pick<AppDeps, 'db' | 'env' | 'logger' | 'now'>,
): Promise<LinkAccess> {
  const unreadable = new Set<string>()
  const rows = await readSettingsJson(deps.db, [NOTIFICATIONS_KEY, LINKS_KEY], { unreadable })
  return {
    enabled: parseNotificationSettings(rows.get(NOTIFICATIONS_KEY), deps.env).linksEnabled,
    generation: linkGenerationFrom(deps, rows, unreadable),
  }
}

const MAX_ATTEMPTS = 5

/**
 * Repairing an unreadable row: the lost generation may have run ahead of the clock (`prev + 1`
 * outpaces it during a burst of revocations, and clocks drift), so the new one is the clock plus
 * this margin rather than the clock itself.
 */
export const REPAIR_MARGIN_MS = 3_600_000

/**
 * The generation that revokes everything issued under `prev`: `max(prev + 1, now)`, or
 * `now + REPAIR_MARGIN_MS` when `prev` is unknown (an unreadable row), never above
 * `Number.MAX_SAFE_INTEGER - 1`. Shared by `revokeLinks` and the restore command (ruling T6-3), so
 * the two cannot drift apart.
 */
export function nextLinkGeneration(prev: number | null, now: number): number {
  const next = prev === null ? now + REPAIR_MARGIN_MS : Math.max(prev + 1, now)
  return Math.min(next, Number.MAX_SAFE_INTEGER - 1)
}

/**
 * Raises the generation and audits `links.revoke { generation }`. Normally the new generation is
 * `max(prev + 1, now)`: strictly increasing, and close to the clock. When the row is unreadable
 * (`prev` unknown) it is `now + REPAIR_MARGIN_MS`: every generation issued before was either the
 * clock at its revocation or `prev + 1` on top of one, so it stays above them unless more than
 * REPAIR_MARGIN_MS worth of revocations ran ahead of the clock (or the clock moved back as far).
 * The stored value `{ generation, nonce }` carries a random nonce: the write is a compare-and-set
 * on the value read, and the audit is guarded on this attempt's own nonce, so two revocations in
 * the same millisecond give two increments with two audits (a lost race reads again), never one
 * increment with two audits. Queries per attempt: read, batch (write + guarded audit; the batch
 * reports whether each landed).
 */
export async function revokeLinks(
  deps: AppDeps,
  actorId: string,
  hooks: { afterRead?: () => Promise<unknown> } = {},
): Promise<{ generation: number }> {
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
      current = null
    }
    await hooks.afterRead?.()
    const now = deps.now()
    const generation = nextLinkGeneration(linkGenerationOf(current), now)
    const valueJson = JSON.stringify({ generation, nonce: crypto.randomUUID() })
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
    const [, audited] = await atomic(db, deps.dialect, [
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
          and value_json = cast(${valueJson} as text))`,
      ),
    ])
    if (audited === 1) return { generation }
  }
  throw new Error('links.revoke: lost the compare-and-set race repeatedly')
}
