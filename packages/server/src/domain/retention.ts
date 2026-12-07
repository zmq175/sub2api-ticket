// P5 data retention: the delivery log (outbox rows and the notification events they were built
// from), the audit log, and the files of tickets closed long ago. Runs in the 5-minute cron;
// Workers-safe. Settings `retention` (owner: this module), 0 days = keep forever.
import { DEFAULT_RETENTION_SETTINGS, RetentionSettings } from '@sub2api-ticket/shared'
import { atomic } from '../db/atomic'
import { chunks } from '../db/chunks'
import type { AppDeps } from '../deps'
import { isAttachmentKey } from '../storage/types'
import { auditQuery } from './audit'
import { mergeFields, readSettingsJson, settingWriteQuery } from './settings'
import { RETENTION_KEY } from './settings-keys'

/** Most rows deleted from each table per run (oldest first). */
export const RETENTION_BATCH = 500

/** Files purged per run: on D1 each is an R2 call inside a 50-subrequest Free invocation. */
const ATTACHMENTS_PER_RUN_D1 = 10
const ATTACHMENTS_PER_RUN_NODE = 100

/**
 * Budget for one `purgeRetention` run on D1 (part of the 5-minute cron's ≤ 38). Measured: 4 at
 * most (settings 1, the three deletes in one batch 1, attachment select 1, attachment mark 1);
 * the budget leaves room to split the deletes per table.
 */
export const EXPECTED_RETENTION_D1_QUERIES = 6

const DAY_MS = 86_400_000

/** Stored value (from `readSettingsJson`), field by field over the defaults. */
export function retentionSettingsFrom(stored: unknown): RetentionSettings {
  return mergeFields(RetentionSettings.shape, DEFAULT_RETENTION_SETTINGS, stored)
}

/** One query. */
export async function getRetentionSettings(deps: Pick<AppDeps, 'db'>): Promise<RetentionSettings> {
  const rows = await readSettingsJson(deps.db, [RETENTION_KEY])
  return retentionSettingsFrom(rows.get(RETENTION_KEY))
}

/** Saves the complete settings; audited as `settings.update { key }`. */
export async function putRetentionSettings(
  deps: AppDeps,
  actorId: string,
  v: RetentionSettings,
): Promise<RetentionSettings> {
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    settingWriteQuery(deps.db, RETENTION_KEY, v, now),
    auditQuery(
      deps.db,
      {
        actorId,
        action: 'settings.update',
        targetType: 'settings',
        targetId: RETENTION_KEY,
        data: { key: RETENTION_KEY },
      },
      now,
    ),
  ])
  return v
}

export interface RetentionResult {
  /** Rows deleted, as the database reported them. */
  events: number
  outbox: number
  audit: number
  /** Files deleted from storage and marked `purged_at`. */
  attachments: number
  /** 1 when the file purge was skipped because the store failed its check. */
  storageDown: number
}

/**
 * One retention run. Deletes are `DELETE … WHERE id IN (SELECT id … ORDER BY created_at LIMIT n)`
 * (both dialects), so each table loses at most RETENTION_BATCH of its oldest expired rows:
 * - `email_outbox`: `sent` and `failed` rows older than `outboxDays` (never `pending`/`sending`);
 * - `notification_events`: claimed rows (`outbox_id` set, `'skipped'` included) older than
 *   `outboxDays`; unclaimed ones still wait for the coalescer and are never deleted;
 * - `audit_logs`: rows older than `auditDays`.
 * Then the files of tickets closed more than `closedAttachmentDays` ago: the object is deleted
 * first and the row marked `purged_at` after (it stays, without a URL), so a failed delete is
 * retried by the next run and never leaves an orphan. Only keys that pass `isAttachmentKey` are
 * ever deleted: a row pointing anywhere else (a crafted or restored row aimed at a backup
 * segment) is marked without touching storage and logged. A store failing `check()` skips the
 * file part for this run.
 */
export async function purgeRetention(deps: AppDeps): Promise<RetentionResult> {
  const { db } = deps
  const out: RetentionResult = { events: 0, outbox: 0, audit: 0, attachments: 0, storageDown: 0 }
  const s = await getRetentionSettings(deps)
  const now = deps.now()

  const deletes = []
  const kinds: ('events' | 'outbox' | 'audit')[] = []
  if (s.outboxDays > 0) {
    const cutoff = now - s.outboxDays * DAY_MS
    kinds.push('events', 'outbox')
    deletes.push(
      db
        .deleteFrom('notificationEvents')
        .where(
          'id',
          'in',
          db
            .selectFrom('notificationEvents')
            .select('id')
            .where('outboxId', 'is not', null)
            .where('createdAt', '<', cutoff)
            .orderBy('createdAt')
            .limit(RETENTION_BATCH),
        )
        .compile(),
      db
        .deleteFrom('emailOutbox')
        .where(
          'id',
          'in',
          db
            .selectFrom('emailOutbox')
            .select('id')
            .where('status', 'in', ['sent', 'failed'])
            .where('createdAt', '<', cutoff)
            .orderBy('createdAt')
            .limit(RETENTION_BATCH),
        )
        .compile(),
    )
  }
  if (s.auditDays > 0) {
    kinds.push('audit')
    deletes.push(
      db
        .deleteFrom('auditLogs')
        .where(
          'id',
          'in',
          db
            .selectFrom('auditLogs')
            .select('id')
            .where('createdAt', '<', now - s.auditDays * DAY_MS)
            .orderBy('createdAt')
            .limit(RETENTION_BATCH),
        )
        .compile(),
    )
  }
  const deleted = await atomic(db, deps.dialect, deletes)
  kinds.forEach((k, i) => {
    out[k] = deleted[i] ?? 0
  })

  if (s.closedAttachmentDays > 0) {
    try {
      await deps.storage.check()
    } catch (err) {
      deps.logger.warn('retention: attachment purge skipped, storage is unavailable', { err })
      out.storageDown = 1
      return out
    }
    out.attachments = await purgeClosedAttachments(deps, now - s.closedAttachmentDays * DAY_MS, now)
  }
  return out
}

/** Two D1 queries: select, then one batch marking what was deleted. Returns the files deleted. */
async function purgeClosedAttachments(deps: AppDeps, cutoff: number, now: number): Promise<number> {
  const { db } = deps
  const rows = await db
    .selectFrom('attachments')
    .innerJoin('tickets', 'tickets.id', 'attachments.ticketId')
    .select(['attachments.id as id', 'attachments.storageKey as storageKey'])
    .where('attachments.purgedAt', 'is', null)
    .where('tickets.status', '=', 'closed')
    .where('tickets.closedAt', '<', cutoff)
    .orderBy('tickets.closedAt')
    .orderBy('attachments.id')
    .limit(deps.dialect === 'd1' ? ATTACHMENTS_PER_RUN_D1 : ATTACHMENTS_PER_RUN_NODE)
    .execute()
  if (rows.length === 0) return 0

  const removed: string[] = []
  const foreign: string[] = []
  for (const part of chunks(rows, 10)) {
    await Promise.all(
      part.map(async (r) => {
        if (!isAttachmentKey(r.storageKey)) {
          // Never delete outside att/: marked so it cannot block later runs, and logged.
          deps.logger.error('retention: attachment row has a non-attachment storage key', {
            attachmentId: r.id,
            storageKey: r.storageKey,
          })
          foreign.push(r.id)
          return
        }
        try {
          await deps.storage.delete(r.storageKey)
          removed.push(r.id)
        } catch (err) {
          // Left unmarked: the next run tries again.
          deps.logger.warn('retention: attachment delete failed', { err, storageKey: r.storageKey })
        }
      }),
    )
  }
  // Marked even if the ticket was reopened since the select: its file is gone either way.
  const markQuery = (ids: string[]) =>
    db
      .updateTable('attachments')
      .set({ purgedAt: now })
      .where('id', 'in', ids)
      .where('purgedAt', 'is', null)
      .compile()
  const removedParts = chunks(removed)
  const marked = await atomic(db, deps.dialect, [
    ...removedParts.map(markQuery),
    ...chunks(foreign).map(markQuery),
  ])
  // Counted from what the marks changed (a concurrent run may have marked some already).
  return marked.slice(0, removedParts.length).reduce((n, x) => n + x, 0)
}
