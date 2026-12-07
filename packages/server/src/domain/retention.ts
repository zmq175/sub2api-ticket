// P5 data retention: the delivery log (outbox rows and the notification events they were built
// from), the audit log, and the files of tickets closed long ago. Runs once an hour (the first
// 5-minute cron tick of each UTC hour, jobs/scheduled.ts);
// Workers-safe. Settings `retention` (owner: this module), 0 days = keep forever.
import { DEFAULT_RETENTION_SETTINGS, RetentionSettings } from '@sub2api-ticket/shared'
import type { CompiledQuery } from 'kysely'
import { atomic } from '../db/atomic'
import { chunks } from '../db/chunks'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { isAttachmentKey } from '../storage/types'
import { auditQuery } from './audit'
import { mergeFields, readSettingsJson, settingWriteQuery } from './settings'
import { RETENTION_KEY } from './settings-keys'

/** Most rows deleted from each table per run (oldest first): Node. */
export const RETENTION_BATCH = 500
/**
 * The same on D1. D1 Free allows 100,000 rows written per day, and a deleted row also writes its
 * index entries (Cloudflare's accounting): 24 runs × 3 tables × 50 rows stay near 15,000 rows
 * written a day even at 4 per delete (the worker test measures one run's `meta.rows_written`).
 * A large backlog therefore drains at 1,200 rows per table per day.
 */
export const RETENTION_BATCH_D1 = 50

/** Files purged per run: on D1 each is an R2 call inside a 50-subrequest Free invocation. */
const ATTACHMENTS_PER_RUN_D1 = 10
const ATTACHMENTS_PER_RUN_NODE = 100
/**
 * Unpurged old files read per run, from a cursor kept in settings (`retention.cursor`). Old files
 * of tickets that never close (auto-close off) are read once per pass over the range, not on
 * every run: on D1 a run reads at most about 2 × 200 rows (files and their tickets).
 */
export const ATTACHMENT_SCAN_D1 = 200
export const ATTACHMENT_SCAN_NODE = 2000

/**
 * Budget for one `purgeRetention` run on D1 (part of the 5-minute cron's ≤ 38). Measured: 4 at
 * most (settings 1, the three deletes in one batch 1, attachment select 1, attachment mark 1);
 * the budget leaves room to split the deletes per table.
 */
export const EXPECTED_RETENTION_D1_QUERIES = 6

const DAY_MS = 86_400_000

/** Where the closed-file scan goes on, `{ after: created_at | null }` (owner: this module). */
export const RETENTION_CURSOR_KEY = 'retention.cursor'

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
 * The deletes of one run, for `atomic()`. Each is `DELETE … WHERE id IN (SELECT id … ORDER BY
 * created_at LIMIT n)` (both dialects), so a table loses at most `batch` (RETENTION_BATCH, or
 * RETENTION_BATCH_D1 on D1) of its oldest expired rows, and every inner select is a range on a
 * `created_at` index that stops after n matches (rows read ≈ rows deleted; EXPLAIN QUERY PLAN pinned in test/retention.test.ts):
 * - `notification_events`: claimed rows (`outbox_id` set, `'skipped'` included) older than
 *   `outboxDays`; unclaimed ones still wait for the coalescer and are never deleted;
 * - `email_outbox`: rows older than `outboxDays` that are neither `pending` nor `sending` (i.e.
 *   `sent`/`failed`). Written as NOT IN: with `status IN ('sent','failed')` SQLite drives the
 *   select from the status index and sorts every sent row, reading the whole delivery log;
 * - `audit_logs`: rows older than `auditDays`.
 */
export function retentionDeletes(
  db: Db,
  s: RetentionSettings,
  now: number,
  batch: number = RETENTION_BATCH,
): { kind: 'events' | 'outbox' | 'audit'; query: CompiledQuery }[] {
  const out: { kind: 'events' | 'outbox' | 'audit'; query: CompiledQuery }[] = []
  if (s.outboxDays > 0) {
    const cutoff = now - s.outboxDays * DAY_MS
    out.push(
      {
        kind: 'events',
        query: db
          .deleteFrom('notificationEvents')
          .where(
            'id',
            'in',
            db
              .selectFrom('notificationEvents')
              .select('id')
              .where('createdAt', '<', cutoff)
              .where('outboxId', 'is not', null)
              .orderBy('createdAt')
              .limit(batch),
          )
          .compile(),
      },
      {
        kind: 'outbox',
        query: db
          .deleteFrom('emailOutbox')
          .where(
            'id',
            'in',
            db
              .selectFrom('emailOutbox')
              .select('id')
              .where('createdAt', '<', cutoff)
              .where('status', 'not in', ['pending', 'sending'])
              .orderBy('createdAt')
              .limit(batch),
          )
          .compile(),
      },
    )
  }
  if (s.auditDays > 0) {
    out.push({
      kind: 'audit',
      query: db
        .deleteFrom('auditLogs')
        .where(
          'id',
          'in',
          db
            .selectFrom('auditLogs')
            .select('id')
            .where('createdAt', '<', now - s.auditDays * DAY_MS)
            .orderBy('createdAt')
            .limit(batch),
        )
        .compile(),
    })
  }
  return out
}

/**
 * One window of the closed-file scan: up to `scan` unpurged files older than `cutoff` (and newer
 * than the cursor `after`), oldest upload first, each with its ticket's status. Driven by the
 * partial index `attachments_unpurged_created_idx (created_at) WHERE purged_at IS NULL` (0006):
 * the purged history is never read, tickets are looked up by primary key, and the LIMIT bounds
 * the rows read per run (about 2 × `scan`) however many old files belong to tickets that never
 * close (auto-close off). The caller picks the files of tickets closed before the cutoff.
 */
export function closedAttachmentsQuery(
  db: Db,
  cutoff: number,
  after: number | null,
  scan: number,
): CompiledQuery {
  let q = db
    .selectFrom('attachments')
    .leftJoin('tickets', 'tickets.id', 'attachments.ticketId')
    .select([
      'attachments.id as id',
      'attachments.storageKey as storageKey',
      'attachments.createdAt as createdAt',
      'tickets.status as status',
      'tickets.closedAt as closedAt',
    ])
    .where('attachments.purgedAt', 'is', null)
    .where('attachments.createdAt', '<', cutoff)
  if (after !== null) q = q.where('attachments.createdAt', '>', after)
  return q.orderBy('attachments.createdAt').limit(scan).compile()
}

export interface RetentionHooks {
  /** Test seam: runs after the attachment select, before any file is deleted. */
  afterSelect?: () => Promise<unknown>
  /** Test seam: files scanned per run (default ATTACHMENT_SCAN_D1 / ATTACHMENT_SCAN_NODE). */
  attachmentScan?: number
}

/**
 * One retention run (the cron calls it once an hour, see jobs/scheduled.ts): the deletes above
 * in one batch, then the files of tickets closed more than `closedAttachmentDays` ago. A file's
 * object is deleted first and its row marked `purged_at` after (the row stays, without a URL), so
 * a failed delete is retried by the next run and never leaves an orphan. Only keys that pass
 * `isAttachmentKey` are ever deleted: a row pointing anywhere else (a crafted or restored row
 * aimed at a backup segment) is marked without touching storage and logged. A store failing
 * `check()` skips the file part for this run. `closed` is terminal in the app (state-machine.ts),
 * so a selected ticket cannot be reopened through the API; if its row changes anyway while the run
 * is under way (a hand edit), the files selected for it are still deleted and marked to match.
 */
export async function purgeRetention(
  deps: AppDeps,
  hooks: RetentionHooks = {},
): Promise<RetentionResult> {
  const { db } = deps
  const out: RetentionResult = { events: 0, outbox: 0, audit: 0, attachments: 0, storageDown: 0 }
  const stored = await readSettingsJson(db, [RETENTION_KEY, RETENTION_CURSOR_KEY])
  const s = retentionSettingsFrom(stored.get(RETENTION_KEY))
  const now = deps.now()

  const batch = deps.dialect === 'd1' ? RETENTION_BATCH_D1 : RETENTION_BATCH
  const deletes = retentionDeletes(db, s, now, batch)
  const deleted = await atomic(
    db,
    deps.dialect,
    deletes.map((d) => d.query),
  )
  deletes.forEach((d, i) => {
    out[d.kind] = deleted[i] ?? 0
  })

  if (s.closedAttachmentDays > 0) {
    try {
      await deps.storage.check()
    } catch (err) {
      deps.logger.warn('retention: attachment purge skipped, storage is unavailable', { err })
      out.storageDown = 1
      return out
    }
    out.attachments = await purgeClosedAttachments(
      deps,
      now - s.closedAttachmentDays * DAY_MS,
      cursorFrom(stored.get(RETENTION_CURSOR_KEY)),
      now,
      hooks,
    )
  }
  return out
}

/** `{ after }` as stored; null (start from the oldest file) when missing or unreadable. */
function cursorFrom(stored: unknown): number | null {
  const after = (stored as { after?: unknown } | null)?.after
  return typeof after === 'number' && Number.isSafeInteger(after) ? after : null
}

interface ScannedFile {
  id: string
  storageKey: string
  createdAt: number
  status: string | null
  closedAt: number | null
}

/**
 * Where the next run's window starts (files with `created_at` above it), from this run's window:
 * - the purge limit was reached: just before the first match left over;
 * - a full window: before its last upload time, so files sharing it are read again rather than
 *   skipped (unless the whole window shares one time: then past it, so the scan always advances);
 * - the end of the range: from the start again (tickets close later; old files of open ones are
 *   read once per pass);
 * - and never past a file whose delete failed, so the next run retries it.
 */
function nextCursor(
  window: ScannedFile[],
  scan: number,
  leftover: ScannedFile | undefined,
  failed: ScannedFile[],
): number | null {
  let next: number | null
  const first = window[0]
  const last = window.at(-1)
  if (leftover) next = leftover.createdAt - 1
  else if (!first || !last || window.length < scan) next = null
  else next = first.createdAt === last.createdAt ? last.createdAt : last.createdAt - 1
  for (const f of failed) next = next === null ? null : Math.min(next, f.createdAt - 1)
  return next
}

/**
 * Two D1 queries: the window select, then one batch marking what was deleted and storing the
 * cursor. Returns the files deleted.
 */
async function purgeClosedAttachments(
  deps: AppDeps,
  cutoff: number,
  after: number | null,
  now: number,
  hooks: RetentionHooks,
): Promise<number> {
  const { db } = deps
  const d1 = deps.dialect === 'd1'
  const limit = d1 ? ATTACHMENTS_PER_RUN_D1 : ATTACHMENTS_PER_RUN_NODE
  const scan = hooks.attachmentScan ?? (d1 ? ATTACHMENT_SCAN_D1 : ATTACHMENT_SCAN_NODE)
  const { rows: window } = await db.executeQuery<ScannedFile>(
    closedAttachmentsQuery(db, cutoff, after, scan),
  )
  const matches = window.filter(
    (f) => f.status === 'closed' && f.closedAt !== null && f.closedAt < cutoff,
  )
  const rows = matches.slice(0, limit)
  const cursor = (failed: ScannedFile[]) =>
    settingWriteQuery(
      db,
      RETENTION_CURSOR_KEY,
      { after: nextCursor(window, scan, matches[limit], failed) },
      now,
    )
  if (rows.length === 0) {
    if (after !== null || window.length >= scan) await db.executeQuery(cursor([]))
    return 0
  }
  await hooks.afterSelect?.()

  const removed: string[] = []
  const foreign: string[] = []
  const failed: ScannedFile[] = []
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
          failed.push(r)
          deps.logger.warn('retention: attachment delete failed', { err, storageKey: r.storageKey })
        }
      }),
    )
  }
  // Marked even if the ticket's row changed since the select: its file is gone either way.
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
    cursor(failed),
  ])
  // Counted from what the marks changed (a concurrent run may have marked some already).
  return marked.slice(0, removedParts.length).reduce((n, x) => n + x, 0)
}
