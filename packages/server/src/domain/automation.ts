// Ticket automation: assignment at creation, and the 5-minute jobs (auto-resolve, auto-close,
// SLA warnings). Workers-safe. Each job reads its candidates once and writes all of them in one
// `atomic()` batch of guarded statements, so a run costs the same few D1 queries whatever its size.
import { type Priority, SLA_RISK_WINDOW_MS, type TicketStatus } from '@sub2api-ticket/shared'
import { type CompiledQuery, sql } from 'kysely'
import { atomic } from '../db/atomic'
import { chunks } from '../db/chunks'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { uuidv7 } from '../ids'
import {
  eventInsertQueries,
  type NotifyInput,
  planNotificationsMany,
  type SlaTarget,
} from './notify'
import { slaNeedsContext, slaQueries } from './sla'
import { getAutomationSettings, getSlaContext } from './sla-settings'
import {
  guardedMessageInsert,
  statusColumns,
  type TicketRow,
  ticketGuardSql,
  type WriteHooks,
} from './tickets'
import { roleFrom } from './users'

const DAY = 86_400_000

// ---------------------------------------------------------------- assignment

/**
 * Who a new ticket in `categoryId` goes to: the category's default assignee while they can still
 * own tickets (active user, agent or admin), else, with `autoAssign: 'round_robin'`, the active
 * agent (team role `agent`) assigned longest ago (never assigned first). Null = unassigned.
 * Two or three queries. The username is for the creation's assignee timeline event.
 */
export async function pickAssignee(
  deps: AppDeps,
  categoryId: string,
): Promise<{ id: string; username: string } | null> {
  const { db } = deps
  const [settings, cat] = await Promise.all([
    getAutomationSettings(deps),
    db
      .selectFrom('categories as c')
      .leftJoin('users as u', 'u.id', 'c.defaultAssigneeId')
      .leftJoin('teamMembers as tm', (join) =>
        join.onRef('tm.userId', '=', 'u.id').on('tm.active', '=', 1),
      )
      .select([
        'u.id as id',
        'u.username as username',
        'u.status as status',
        'u.email as email',
        'u.sub2apiRole as sub2apiRole',
        'tm.role as memberRole',
      ])
      .where('c.id', '=', categoryId)
      .executeTakeFirst(),
  ])
  if (cat?.id && cat.status === 'active') {
    const role = roleFrom(
      { sub2apiRole: cat.sub2apiRole ?? '', email: cat.email ?? '' },
      cat.memberRole,
      deps.env.BOOTSTRAP_ADMIN_EMAILS,
    )
    if (role === 'agent' || role === 'admin') return { id: cat.id, username: cat.username ?? '' }
  }
  if (settings.autoAssign !== 'round_robin') return null
  const next = await db
    .selectFrom('teamMembers as tm')
    .innerJoin('users as u', 'u.id', 'tm.userId')
    .select(['u.id as id', 'u.username as username'])
    .where('tm.active', '=', 1)
    .where('tm.role', '=', 'agent')
    .where('u.status', '=', 'active')
    .orderBy(sql`case when tm.last_assigned_at is null then 0 else 1 end`)
    .orderBy('tm.lastAssignedAt')
    .orderBy('tm.createdAt')
    .orderBy('tm.id')
    .limit(1)
    .executeTakeFirst()
  return next ?? null
}

/** For the creation batch: the picked assignee moves to the back of the rotation. */
export function assignedStampQuery(db: Db, userId: string, now: number): CompiledQuery {
  return db
    .updateTable('teamMembers')
    .set({ lastAssignedAt: now })
    .where('userId', '=', userId)
    .compile()
}

// ---------------------------------------------------------------- jobs

export interface AutomationOptions {
  /** Tickets per run; default 50 on Node, 10 on D1 (per-invocation query and CPU budget). */
  limit?: number
  /** Test seam: runs after the candidates are read and before the write batch. */
  hooks?: WriteHooks
}

const limitOf = (deps: AppDeps, opts: AutomationOptions) =>
  opts.limit ?? (deps.dialect === 'd1' ? 10 : 50)

/** How many of the event messages `ids` landed (chunked: D1-safe). */
async function countLanded(db: Db, ids: string[]): Promise<number> {
  let n = 0
  for (const part of chunks(ids)) {
    const r = await db
      .selectFrom('messages')
      .select((eb) => eb.fn.countAll().as('n'))
      .where('id', 'in', part)
      .executeTakeFirstOrThrow()
    n += Number(r.n)
  }
  return n
}

/**
 * Moves each row to `next` with the usual status bookkeeping and SLA columns, and writes a system
 * status event (no author). Each UPDATE is guarded on the status and `status_changed_at` that were
 * read, so anything that changed the status since — a user reply, even one followed by a move
 * back to the same status — wins and the row is skipped; its event and notifications are guarded
 * on the UPDATE having landed. Returns how many tickets moved.
 */
async function moveStatus(
  deps: AppDeps,
  rows: TicketRow[],
  next: TicketStatus,
  notify: ((row: TicketRow) => NotifyInput) | null,
  hooks: WriteHooks = {},
): Promise<{ processed: number }> {
  if (rows.length === 0) return { processed: 0 }
  const { db } = deps
  const now = deps.now()
  const needsSla = rows.some((r) => slaNeedsContext(r, { next, priority: r.priority as Priority }))
  const ctx = needsSla ? await getSlaContext(deps) : null
  const planned = notify ? await planNotificationsMany(deps, rows.map(notify)) : []

  const eventIds: string[] = []
  const queries: CompiledQuery[] = []
  for (const [i, r] of rows.entries()) {
    const prev = r.status as TicketStatus
    const priority = r.priority as Priority
    const set = {
      updatedAt: now,
      lastActivityAt: now,
      ...statusColumns(prev, next, now),
      ...slaQueries(r, { next, priority, now }, ctx),
    }
    // Candidates were selected by `status_changed_at <= cutoff`, so it is never NULL here.
    const update = db
      .updateTable('tickets')
      .set(set)
      .where('id', '=', r.id)
      .where('status', '=', prev)
      .where('statusChangedAt', '=', r.statusChangedAt as number)
      // Deadlines were computed from the priority we read: a concurrent priority change wins.
      .where('priority', '=', priority)
    const guard = { ticketId: r.id, now, status: next }
    const eventId = uuidv7()
    eventIds.push(eventId)
    queries.push(
      update.compile(),
      guardedMessageInsert(
        db,
        {
          id: eventId,
          ticketId: r.id,
          authorId: null,
          kind: 'event',
          body: '',
          eventJson: JSON.stringify({ type: 'status', from: prev, to: next }),
          createdAt: now,
        },
        guard,
      ),
      ...eventInsertQueries(db, planned[i] ?? [], { where: ticketGuardSql(guard) }),
    )
  }
  await hooks.afterRead?.()
  await atomic(db, deps.dialect, queries)
  return { processed: await countLanded(db, eventIds) }
}

/**
 * Resolves tickets that have waited on the user for `autoResolveDays` (0 = off), oldest first,
 * and tells the requester (`ticket_resolved`).
 */
export async function autoResolve(
  deps: AppDeps,
  opts: AutomationOptions = {},
): Promise<{ processed: number }> {
  const { autoResolveDays } = await getAutomationSettings(deps)
  if (autoResolveDays === 0) return { processed: 0 }
  const rows = await deps.db
    .selectFrom('tickets')
    .selectAll()
    .where('status', '=', 'waiting_user')
    .where('statusChangedAt', '<=', deps.now() - autoResolveDays * DAY)
    .orderBy('statusChangedAt')
    .orderBy('id')
    .limit(limitOf(deps, opts))
    .execute()
  return await moveStatus(
    deps,
    rows,
    'resolved',
    (r) => ({ type: 'auto_resolved', ticket: r }),
    opts.hooks,
  )
}

/** Closes tickets resolved for `autoCloseDays` (0 = off), oldest first. Sends no mail. */
export async function autoClose(
  deps: AppDeps,
  opts: AutomationOptions = {},
): Promise<{ processed: number }> {
  const { autoCloseDays } = await getAutomationSettings(deps)
  if (autoCloseDays === 0) return { processed: 0 }
  const rows = await deps.db
    .selectFrom('tickets')
    .selectAll()
    .where('status', '=', 'resolved')
    .where('statusChangedAt', '<=', deps.now() - autoCloseDays * DAY)
    .orderBy('statusChangedAt')
    .orderBy('id')
    .limit(limitOf(deps, opts))
    .execute()
  return await moveStatus(deps, rows, 'closed', null, opts.hooks)
}

/**
 * Warns once per deadline about tickets whose earliest open deadline is within
 * `SLA_RISK_WINDOW_MS` or already past (the queue's SLA-risk rule): `sla_warning` to the assignee,
 * or to staff with new-ticket mail when unassigned. `sla_warned_at` marks the warning; it is
 * cleared whenever another deadline becomes the one that counts: the first response is given (the
 * resolution deadline then gets its own warning), the priority changes, or the ticket resumes
 * from waiting_user (new resolve deadline). A ticket changed since it was read is left for the
 * next run.
 */
export async function slaWarnings(
  deps: AppDeps,
  opts: AutomationOptions = {},
): Promise<{ processed: number }> {
  const { db } = deps
  const now = deps.now()
  const riskBy = now + SLA_RISK_WINDOW_MS
  const rows = await db
    .selectFrom('tickets')
    .selectAll()
    .where('status', 'in', ['open', 'in_progress'])
    .where('slaWarnedAt', 'is', null)
    .where(
      sql<boolean>`((first_response_at is null and first_response_due_at <= ${riskBy})
        or resolve_due_at <= ${riskBy})`,
    )
    .orderBy('createdAt')
    .orderBy('id')
    .limit(limitOf(deps, opts))
    .execute()
  if (rows.length === 0) return { processed: 0 }

  const inputs: NotifyInput[] = rows.map((r) => {
    const first =
      r.firstResponseAt === null && r.firstResponseDueAt !== null
        ? Number(r.firstResponseDueAt)
        : null
    const resolve = r.resolveDueAt === null ? null : Number(r.resolveDueAt)
    const target: SlaTarget =
      first !== null && (resolve === null || first <= resolve) ? 'first_response' : 'resolution'
    const due = (target === 'first_response' ? first : resolve) as number
    return { type: 'sla_warning', ticket: r, target, overdue: due < now }
  })
  const planned = await planNotificationsMany(deps, inputs)
  const queries: CompiledQuery[] = []
  rows.forEach((r, i) => {
    queries.push(
      db
        .updateTable('tickets')
        .set({ slaWarnedAt: now })
        .where('id', '=', r.id)
        .where('slaWarnedAt', 'is', null)
        .where('updatedAt', '=', r.updatedAt)
        .compile(),
      ...eventInsertQueries(db, planned[i] ?? [], {
        where: sql`exists (select 1 from tickets where id = ${r.id} and sla_warned_at = ${now})`,
      }),
    )
  })
  await opts.hooks?.afterRead?.()
  await atomic(db, deps.dialect, queries)
  let processed = 0
  for (const part of chunks(rows.map((r) => r.id))) {
    const r = await db
      .selectFrom('tickets')
      .select((eb) => eb.fn.countAll().as('n'))
      .where('id', 'in', part)
      .where('slaWarnedAt', '=', now)
      .executeTakeFirstOrThrow()
    processed += Number(r.n)
  }
  return { processed }
}
