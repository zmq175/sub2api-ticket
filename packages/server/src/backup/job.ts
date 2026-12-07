// Workers-safe. Backup jobs (`backups` table): manual and daily scheduled creation, one writer step
// per tick with recovery from steps the platform killed (CPU limit), retention and deletion.
//
// D1 query budget of one tick (≤ EXPECTED_BACKUP_D1_QUERIES; a batch counts once):
// - no active job: job 1 + settings 1 + scheduled insert 1 = 3;
// - a writer step: job 1 + lease 1 + schema ≤ 1 (first step only, which reads no pages)
//   + pages ≤ BACKUP_PAGES_PER_STEP_D1 + settings ≤ 1 (finishing step only) + write-back 1 ≤ 10;
// - a deleting job: job 1 + lease 1 + update or delete 1 = 3 (objects are deleted through R2);
// - a job failed before its step (TIMEOUT, CPU_LIMIT): job 1 + update 1 = 2.
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_NOTE,
  type BackupDto,
  type BackupErrorCode,
  type BackupManifest,
  type BackupSettings,
  type BackupStatus,
  type BackupSummary,
  type BackupTrigger,
  GeneralSettings,
} from '@sub2api-ticket/shared'
import { type CompiledQuery, type Selectable, sql } from 'kysely'
import { atomic } from '../db/atomic'
import { chunks } from '../db/chunks'
import type { BackupsTable } from '../db/schema'
import type { AppDeps } from '../deps'
import { guardedAuditQuery } from '../domain/audit'
import { backupSettingsFrom, getBackupSettings } from '../domain/backup-settings'
import { DEFAULT_TIMEZONE } from '../domain/general-settings'
import { mergeFields, readSettingsJson } from '../domain/settings'
import { BACKUP_KEY, GENERAL_KEY } from '../domain/settings-keys'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import { APP_VERSION } from '../version'
import { currentSchema } from './rows'
import { secretCheck } from './secret-check'
import { BACKUP_TABLES } from './tables'
import { type StepBudget, startWriter, stepWriter, summaryOf, type WriterState } from './writer'

/** Rows per step on D1 when a job starts, and the ceiling it grows back to. */
export const BACKUP_SLICE_ROWS_START = 2000
/** Smallest slice: killed steps halve the slice down to this. */
export const BACKUP_SLICE_ROWS_MIN = 50
/** Killed steps at the smallest slice (without the slice growing back in between) → CPU_LIMIT. */
export const BACKUP_KILLS_AT_MIN = 3
/** Consecutive clean steps after which the slice doubles (up to BACKUP_SLICE_ROWS_START). */
export const BACKUP_CLEAN_STEPS_TO_GROW = 3
export const BACKUP_PAGES_PER_STEP_D1 = 6
export const BACKUP_SEGMENT_MAX_BYTES_D1 = 4 * 1024 * 1024
export const BACKUP_SEGMENT_MAX_BYTES_NODE = 8 * 1024 * 1024
/** Upper bound of one tick's D1 queries (see the top of this file); measured by the worker tests. */
export const EXPECTED_BACKUP_D1_QUERIES = 13
/** A step's lease: a later tick treats a step still marked as started after this as killed. */
export const BACKUP_LEASE_MS = 240_000
/** Consecutive failing (throwing) steps → STEP_FAILED. */
export const BACKUP_MAX_FAILURES = 5
/** Jobs not finished this long after creation → TIMEOUT. */
export const BACKUP_TIMEOUT_MS = 48 * 3_600_000
/** Node: one tick keeps stepping for at most this long. */
export const NODE_BACKUP_TICK_MS = 20_000
export const BACKUP_DELETE_SEGMENTS_PER_TICK = 200
/** Failed jobs are deleted this long after they failed (when a later job finishes). */
export const FAILED_BACKUP_TTL_MS = 7 * 86_400_000

export type BackupRow = Selectable<BackupsTable>

/** `backups/<id>/<NNNNN>.part`, from 00000. */
export function segmentKey(id: string, n: number): string {
  return `backups/${id}/${String(n).padStart(5, '0')}.part`
}

const SEGMENT_ID = /^[0-9a-f-]{36}$/
const isSegmentId = (id: string) => SEGMENT_ID.test(id)

/** `sub2api-ticket-backup-<YYYYMMDD-HHmmss UTC>-<first 8 of id>.tar.gz`. */
export function backupFileName(row: Pick<BackupRow, 'id' | 'createdAt'>): string {
  const iso = new Date(row.createdAt).toISOString()
  const stamp = `${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}`
  return `sub2api-ticket-backup-${stamp}-${row.id.slice(0, 8)}.tar.gz`
}

/** Error text as stored: one line, at most 200 characters. */
function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.replace(/[\r\n]+/g, ' ').slice(0, 200)
}

const CPU_LIMIT_MESSAGE = `Steps were stopped by the platform ${BACKUP_KILLS_AT_MIN} times at ${BACKUP_SLICE_ROWS_MIN} rows per step`
const TIMEOUT_MESSAGE = 'The backup did not finish within 48 hours'

/** INSERT … SELECT of a new queued job; PG needs the parameter types spelled out. */
function insertJobSql(j: {
  id: string
  trigger: BackupTrigger
  scheduledFor: string | null
  includeAttachments: boolean
  createdBy: string | null
  now: number
}) {
  return sql`INSERT INTO backups (id, status, trigger, scheduled_for, include_attachments,
      created_by, created_at, app_version, state_json, slice_rows, updated_at)
    SELECT cast(${j.id} as text), cast('queued' as text), cast(${j.trigger} as text),
      cast(${j.scheduledFor} as text), cast(${j.includeAttachments ? 1 : 0} as integer),
      cast(${j.createdBy} as text), cast(${j.now} as bigint), cast(${APP_VERSION} as text),
      cast('null' as text), cast(${BACKUP_SLICE_ROWS_START} as bigint), cast(${j.now} as bigint)`
}

/**
 * Queues a manual backup and audits it (`backup.create`). 409 BACKUP_RUNNING while another job
 * is queued or running.
 */
export async function createBackupJob(
  deps: AppDeps,
  opts: { trigger: 'manual'; includeAttachments: boolean; createdBy: string },
): Promise<BackupRow> {
  const now = deps.now()
  const id = uuidv7()
  const insert = insertJobSql({ id, ...opts, scheduledFor: null, now })
  await atomic(deps.db, deps.dialect, [
    sql`${insert}
      WHERE NOT EXISTS (SELECT 1 FROM backups WHERE status IN ('queued', 'running'))`.compile(
      deps.db,
    ),
    guardedAuditQuery(
      deps.db,
      {
        actorId: opts.createdBy,
        action: 'backup.create',
        targetType: 'backup',
        targetId: id,
        data: { includeAttachments: opts.includeAttachments },
      },
      now,
      sql`exists (select 1 from backups where id = ${id})`,
    ),
  ])
  const row = await deps.db
    .selectFrom('backups')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst()
  if (!row) throw new AppError(409, 'BACKUP_RUNNING', 'A backup is already queued or running')
  return row
}

/**
 * Creates the scheduled job of local day `scheduledFor` unless a job is active or that day's job
 * exists (one statement). False when nothing was inserted; never throws (a database error is
 * logged and the next tick tries again).
 */
export async function ensureScheduledJob(
  deps: AppDeps,
  opts: { scheduledFor: string; includeAttachments: boolean },
): Promise<boolean> {
  try {
    const insert = insertJobSql({
      id: uuidv7(),
      trigger: 'schedule',
      scheduledFor: opts.scheduledFor,
      includeAttachments: opts.includeAttachments,
      createdBy: null,
      now: deps.now(),
    })
    const r = await sql`${insert}
      WHERE NOT EXISTS (
        SELECT 1 FROM backups WHERE status IN ('queued', 'running', 'deleting'))
      ON CONFLICT DO NOTHING`.execute(deps.db)
    return Number(r.numAffectedRows ?? 0) > 0
  } catch (err) {
    deps.logger.error('scheduled backup could not be created', { err })
    return false
  }
}

/** Marks a job for deletion (any status; a running job stops at its next step). Audited. */
export async function markDeleting(deps: AppDeps, actorId: string, id: string): Promise<void> {
  const row = await deps.db
    .selectFrom('backups')
    .select('id')
    .where('id', '=', id)
    .executeTakeFirst()
  if (!row) throw new AppError(404, 'BACKUP_NOT_FOUND', 'Backup not found')
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    deps.db
      .updateTable('backups')
      .set({ status: 'deleting', updatedAt: now })
      .where('id', '=', id)
      .compile(),
    guardedAuditQuery(
      deps.db,
      { actorId, action: 'backup.delete', targetType: 'backup', targetId: id },
      now,
      sql`exists (select 1 from backups where id = ${id})`,
    ),
  ])
}

/** Newest first, at most 100. Two queries. */
export async function listBackups(deps: Pick<AppDeps, 'db'>): Promise<BackupDto[]> {
  const rows = await deps.db
    .selectFrom('backups')
    .selectAll()
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(100)
    .execute()
  const ids = [...new Set(rows.flatMap((r) => (r.createdBy ? [r.createdBy] : [])))]
  const names = new Map<string, string>()
  for (const part of chunks(ids)) {
    const users = await deps.db
      .selectFrom('users')
      .select(['id', 'username'])
      .where('id', 'in', part)
      .execute()
    for (const u of users) names.set(u.id, u.username)
  }
  return rows.map((r) => toBackupDto(r, names))
}

function parseState(json: string): WriterState | null {
  try {
    const v = JSON.parse(json) as WriterState | null
    return v && typeof v === 'object' && typeof v.backupId === 'string' ? v : null
  } catch {
    return null
  }
}

function parseSummary(json: string | null): BackupSummary | null {
  if (!json) return null
  try {
    return JSON.parse(json) as BackupSummary
  } catch {
    return null
  }
}

/** `names`: user id → username, for `createdBy`. */
export function toBackupDto(row: BackupRow, names: Map<string, string>): BackupDto {
  const state = parseState(row.stateJson)
  const summary = parseSummary(row.summaryJson)
  const table = state?.phase === 'tables' ? (BACKUP_TABLES[state.table]?.name ?? null) : null
  return {
    id: row.id,
    status: row.status as BackupStatus,
    trigger: row.trigger as BackupTrigger,
    includeAttachments: row.includeAttachments === 1,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdBy: row.createdBy
      ? { id: row.createdBy, name: names.get(row.createdBy) ?? row.createdBy }
      : null,
    appVersion: row.appVersion,
    schemaVersion: row.schemaVersion,
    sizeBytes: row.sizeBytes,
    progress: {
      table,
      rows: state ? Object.values(state.counts).reduce((a, b) => a + b, 0) : 0,
      attachments: state?.attachments.count ?? 0,
    },
    summary: summary
      ? {
          tables: summary.tables,
          attachments: {
            count: summary.attachments.count,
            bytes: summary.attachments.bytes,
            missing: summary.attachments.missing.length,
          },
        }
      : null,
    error: row.errorCode
      ? { code: row.errorCode as BackupErrorCode, message: row.error ?? '' }
      : null,
  }
}

// ---------------------------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------------------------

export interface BackupTickResult {
  created: number
  steps: number
  done: number
  failed: number
  deletedSegments: number
}

export interface BackupTickHooks {
  /** After each step's write-back, before the next step, with the state just written. */
  betweenSteps?: (s: WriterState) => Promise<void>
  /** Overrides parts of the runtime's step budget (tests). */
  budget?: Partial<StepBudget>
}

type Outcome = 'continue' | 'stop'

/**
 * The `backupTick` job (every 5 minutes, last in the list). D1: one step (or one deletion batch,
 * or the schedule check) per invocation. Node: steps until nothing is left to do or
 * NODE_BACKUP_TICK_MS has passed, with no page or row limit per step.
 */
export async function backupTick(
  deps: AppDeps,
  hooks: BackupTickHooks = {},
): Promise<BackupTickResult> {
  const res: BackupTickResult = { created: 0, steps: 0, done: 0, failed: 0, deletedSegments: 0 }
  const started = deps.now()
  for (;;) {
    const job = await deps.db
      .selectFrom('backups')
      .selectAll()
      .where('status', 'in', ['queued', 'running', 'deleting'])
      .orderBy('createdAt')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst()
    if (!job) {
      // Settings are read only here; a job created now advances from the next tick.
      if (await scheduleIfDue(deps)) res.created++
      break
    }
    const outcome =
      job.status === 'deleting'
        ? await deleteStep(deps, job, res)
        : await writeStep(deps, job, res, hooks)
    if (deps.dialect === 'd1' || outcome === 'stop') break
    if (deps.now() - started >= NODE_BACKUP_TICK_MS) break
  }
  return res
}

/** Local date and time of day in `timeZone` (UTC if the zone is unknown). */
function localClock(ms: number, timeZone: string): { date: string; time: string } {
  let f: Intl.DateTimeFormat
  const opts: Intl.DateTimeFormatOptions = {
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }
  try {
    f = new Intl.DateTimeFormat('en-US', { ...opts, timeZone })
  } catch {
    f = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' })
  }
  const p: Record<string, string> = {}
  for (const part of f.formatToParts(ms)) p[part.type] = part.value
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` }
}

/** Creates today's scheduled job once the configured local time has passed. */
async function scheduleIfDue(deps: AppDeps): Promise<boolean> {
  const rows = await readSettingsJson(deps.db, [BACKUP_KEY, GENERAL_KEY])
  const settings: BackupSettings = backupSettingsFrom(rows.get(BACKUP_KEY))
  if (!settings.enabled) return false
  const { timezone } = mergeFields(
    { timezone: GeneralSettings.shape.timezone },
    { timezone: DEFAULT_TIMEZONE },
    rows.get(GENERAL_KEY),
  )
  const local = localClock(deps.now(), timezone)
  if (local.time < settings.time) return false
  return ensureScheduledJob(deps, {
    scheduledFor: local.date,
    includeAttachments: settings.includeAttachments,
  })
}

function failQuery(
  deps: AppDeps,
  id: string,
  code: BackupErrorCode,
  message: string,
  now: number,
): CompiledQuery {
  return deps.db
    .updateTable('backups')
    .set({
      status: 'failed',
      errorCode: code,
      error: errorText(message),
      finishedAt: now,
      stepStartedAt: null,
      leaseUntil: null,
      updatedAt: now,
    })
    .where('id', '=', id)
    .where('status', 'in', ['queued', 'running'])
    .compile()
}

function budgetFor(deps: AppDeps, sliceRows: number, hooks: BackupTickHooks): StepBudget {
  const base: StepBudget =
    deps.dialect === 'd1'
      ? {
          pages: BACKUP_PAGES_PER_STEP_D1,
          rows: sliceRows,
          segmentBytes: BACKUP_SEGMENT_MAX_BYTES_D1,
        }
      : {
          pages: Number.POSITIVE_INFINITY,
          rows: Number.POSITIVE_INFINITY,
          segmentBytes: BACKUP_SEGMENT_MAX_BYTES_NODE,
        }
  return { ...base, ...hooks.budget }
}

async function writeStep(
  deps: AppDeps,
  job: BackupRow,
  res: BackupTickResult,
  hooks: BackupTickHooks,
): Promise<Outcome> {
  const { db } = deps
  const now = deps.now()
  if (now - job.createdAt >= BACKUP_TIMEOUT_MS) {
    await db.executeQuery(failQuery(deps, job.id, 'TIMEOUT', TIMEOUT_MESSAGE, now))
    deps.logger.warn('backup timed out', { backupId: job.id })
    res.failed++
    return 'continue'
  }

  // The lease is free (expired or released): a step still marked as started was killed.
  const leaseFree = job.leaseUntil === null || job.leaseUntil < now
  if (!leaseFree) return 'stop'
  const killed = job.stepStartedAt !== null
  let slice = job.sliceRows
  let kills = job.kills
  let clean = job.cleanSteps
  if (killed) {
    clean = 0
    if (slice > BACKUP_SLICE_ROWS_MIN)
      slice = Math.max(BACKUP_SLICE_ROWS_MIN, Math.floor(slice / 2))
    else kills++
    deps.logger.warn('backup step was stopped before it finished', {
      backupId: job.id,
      sliceRows: slice,
      killsAtMin: kills,
    })
  }
  // Claims and failures are guarded by the row as read, so concurrent ticks cannot both act.
  if (kills >= BACKUP_KILLS_AT_MIN) {
    await db.executeQuery(
      deps.db
        .updateTable('backups')
        .set({
          status: 'failed',
          errorCode: 'CPU_LIMIT',
          error: CPU_LIMIT_MESSAGE,
          kills,
          finishedAt: now,
          stepStartedAt: null,
          leaseUntil: null,
          updatedAt: now,
        })
        .where('id', '=', job.id)
        .where('status', '=', job.status)
        .where('updatedAt', '=', job.updatedAt)
        .compile(),
    )
    deps.logger.warn('backup failed: steps keep exceeding the CPU limit', { backupId: job.id })
    res.failed++
    return 'continue'
  }

  const claim = await db
    .updateTable('backups')
    .set({
      status: 'running',
      startedAt: job.startedAt ?? now,
      leaseUntil: now + BACKUP_LEASE_MS,
      stepStartedAt: now,
      sliceRows: slice,
      kills,
      cleanSteps: clean,
      updatedAt: now,
    })
    .where('id', '=', job.id)
    .where('status', '=', job.status)
    .where('updatedAt', '=', job.updatedAt)
    .where((eb) => eb.or([eb('leaseUntil', 'is', null), eb('leaseUntil', '<', now)]))
    .executeTakeFirst()
  if (Number(claim.numUpdatedRows ?? 0) === 0) return 'stop'

  // Lets go of the lease when the write-back's guard no longer holds (the job was marked for
  // deletion or failed meanwhile), so its deletion need not wait for the lease to run out.
  const release = db
    .updateTable('backups')
    .set({ stepStartedAt: null, leaseUntil: null })
    .where('id', '=', job.id)
    .where('stepStartedAt', '=', now)
    .compile()

  let state = parseState(job.stateJson)
  const first = state === null
  let written = 0
  let next: WriterState
  try {
    if (!state) state = startWriter(await manifestFor(deps, job, now))
    next = await stepWriter(
      { db, storage: deps.storage, now: deps.now },
      state,
      {
        put: async (index, bytes) => {
          await deps.storage.put(segmentKey(job.id, index), bytes, 'application/gzip')
          written += bytes.byteLength
        },
      },
      budgetFor(deps, slice, hooks),
    )
  } catch (err) {
    const failures = job.failures + 1
    const message = errorText(err)
    deps.logger.warn('backup step failed', { backupId: job.id, failures, err })
    const at = deps.now()
    const update =
      failures >= BACKUP_MAX_FAILURES
        ? db.updateTable('backups').set({
            status: 'failed',
            errorCode: 'STEP_FAILED',
            error: message,
            failures,
            finishedAt: at,
            stepStartedAt: null,
            leaseUntil: null,
            updatedAt: at,
          })
        : db.updateTable('backups').set({
            failures,
            error: message,
            cleanSteps: 0,
            stepStartedAt: null,
            leaseUntil: null,
            updatedAt: at,
          })
    await atomic(db, deps.dialect, [
      update
        .where('id', '=', job.id)
        .where('status', '=', 'running')
        .where('stepStartedAt', '=', now)
        .compile(),
      release,
    ])
    if (failures >= BACKUP_MAX_FAILURES) res.failed++
    return 'stop'
  }

  clean++
  if (clean >= BACKUP_CLEAN_STEPS_TO_GROW) {
    slice = Math.min(BACKUP_SLICE_ROWS_START, slice * 2)
    clean = 0
    kills = 0
  }
  const done = next.phase === 'done'
  const at = deps.now()
  const queries: CompiledQuery[] = [
    db
      .updateTable('backups')
      .set({
        stateJson: JSON.stringify(next),
        segments: next.segment,
        sizeBytes: job.sizeBytes + written,
        stepStartedAt: null,
        leaseUntil: null,
        failures: 0,
        error: null,
        kills,
        cleanSteps: clean,
        sliceRows: slice,
        updatedAt: at,
        ...(first ? { asOf: next.asOf, schemaVersion: next.manifest.schemaVersion } : {}),
        ...(done
          ? {
              status: 'done',
              finishedAt: next.finishedAt ?? at,
              summaryJson: JSON.stringify(summaryOf(next)),
            }
          : {}),
      })
      .where('id', '=', job.id)
      .where('status', '=', 'running')
      .where('stepStartedAt', '=', now)
      .compile(),
    release,
  ]
  if (done) {
    // Retention runs with the write-back, so it counts the job that just finished.
    const { keep } = await getBackupSettings(deps)
    queries.push(
      sql`UPDATE backups SET status = 'deleting', updated_at = ${at}
        WHERE status = 'done' AND id NOT IN (
          SELECT id FROM backups WHERE status = 'done'
          ORDER BY created_at DESC, id DESC LIMIT ${keep})`.compile(db),
      sql`UPDATE backups SET status = 'deleting', updated_at = ${at}
        WHERE status = 'failed'
          AND COALESCE(finished_at, updated_at) < ${at - FAILED_BACKUP_TTL_MS}`.compile(db),
    )
  }
  await atomic(db, deps.dialect, queries)
  res.steps++
  if (done) {
    res.done++
    deps.logger.info('backup finished', {
      backupId: job.id,
      segments: next.segment,
      sizeBytes: job.sizeBytes + written,
    })
    if (next.attachments.skipped > 0) {
      deps.logger.warn(
        'backup skipped attachment rows whose storage key is not an attachment key',
        {
          backupId: job.id,
          skipped: next.attachments.skipped,
        },
      )
    }
  }
  await hooks.betweenSteps?.(next)
  return 'continue'
}

async function manifestFor(deps: AppDeps, job: BackupRow, asOf: number): Promise<BackupManifest> {
  const schema = await currentSchema(deps.db)
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    backupId: job.id,
    appVersion: job.appVersion,
    schemaVersion: schema.version,
    schemaMigration: schema.migration,
    createdAt: job.createdAt,
    asOf,
    source: {
      dialect: deps.dialect,
      runtime: deps.dialect === 'd1' ? 'workers' : 'node',
    },
    tables: BACKUP_TABLES.map((t) => t.name),
    includeAttachments: job.includeAttachments === 1,
    secretCheck: await secretCheck(deps.env.APP_SECRET, job.id),
    note: BACKUP_MANIFEST_NOTE,
  }
}

/**
 * Deletes up to BACKUP_DELETE_SEGMENTS_PER_TICK segment objects of a `deleting` job (one batch per
 * tick), then its row. One index past `segments` is deleted too: a step in flight when the job was marked may
 * have written it without recording it.
 */
async function deleteStep(deps: AppDeps, job: BackupRow, res: BackupTickResult): Promise<Outcome> {
  const { db } = deps
  const now = deps.now()
  const claim = await db
    .updateTable('backups')
    .set({ leaseUntil: now + BACKUP_LEASE_MS, updatedAt: now })
    .where('id', '=', job.id)
    .where('status', '=', 'deleting')
    .where('updatedAt', '=', job.updatedAt)
    .where((eb) => eb.or([eb('leaseUntil', 'is', null), eb('leaseUntil', '<', now)]))
    .executeTakeFirst()
  if (Number(claim.numUpdatedRows ?? 0) === 0) return 'stop'

  // A row whose id cannot form a segment key (not one this code created) has no objects.
  const total = isSegmentId(job.id) ? job.segments + 1 : 0
  const allowance = BACKUP_DELETE_SEGMENTS_PER_TICK - res.deletedSegments
  const end = Math.min(total, job.deletedSegments + allowance)
  let at = job.deletedSegments
  try {
    for (; at < end; at++) await deps.storage.delete(segmentKey(job.id, at))
  } catch (err) {
    deps.logger.warn('backup segment could not be deleted', { backupId: job.id, segment: at, err })
  }
  res.deletedSegments += at - job.deletedSegments
  if (at >= total) {
    await db
      .deleteFrom('backups')
      .where('id', '=', job.id)
      .where('status', '=', 'deleting')
      .execute()
    // Node may go on with the next job while this tick's deletion allowance lasts.
    return res.deletedSegments < BACKUP_DELETE_SEGMENTS_PER_TICK ? 'continue' : 'stop'
  }
  await db
    .updateTable('backups')
    .set({ deletedSegments: at, leaseUntil: null, updatedAt: deps.now() })
    .where('id', '=', job.id)
    .where('status', '=', 'deleting')
    .execute()
  return 'stop'
}
