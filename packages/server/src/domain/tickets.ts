import type {
  AgentPatchBody as AgentPatchBodySchema,
  AttachmentDto,
  CreateTicketBody as CreateTicketBodySchema,
  MessageKind,
  Priority,
  QueueQuery as QueueQuerySchema,
  ReplyBody as ReplyBodySchema,
  RequesterSummary,
  Role,
  TicketEventPayload,
  TicketRatingDto,
  TicketSlaDto,
  TicketStatus,
} from '@sub2api-ticket/shared'
import { INT4_MAX, SLA_RISK_WINDOW_MS } from '@sub2api-ticket/shared'
import { type CompiledQuery, type RawBuilder, type Selectable, sql } from 'kysely'
import type { z } from 'zod'
import { atomic } from '../db/atomic'
import { chunks } from '../db/chunks'
import type { Db, MessagesTable, TicketsTable } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { formatTicketNo, uuidv7 } from '../ids'
import { attachmentsByMessage, linkAttachmentsQuery, validateAttachmentIds } from './attachments'
import { type AuditAction, type AuditEntry, guardedAuditQuery } from './audit'
import { assignedStampQuery, pickAssignee } from './automation'
import { getLimits, verifyTurnstile } from './limits'
import { eventInsertQueries, type NotifyInput, planNotifications } from './notify'
import { checkRateLimit } from './rate-limit'
import {
  type SlaContext,
  type SlaRow,
  slaNeedsContext,
  slaOnCreate,
  slaQueries,
  slaState,
} from './sla'
import { getSlaContext } from './sla-settings'
import { type TicketEvent, transition } from './state-machine'
import { resolveRole, type UserRow } from './users'
import { assertVisible, visibleTo } from './visibility'
import { getWorkspaceSettings } from './workspace-settings'

type CreateTicketBody = z.infer<typeof CreateTicketBodySchema>
type ReplyBody = z.infer<typeof ReplyBodySchema>
type AgentPatchBody = z.infer<typeof AgentPatchBodySchema>
type QueueQuery = z.infer<typeof QueueQuerySchema>

const HOUR = 3_600_000

export interface TicketDto {
  id: string
  number: number
  numberLabel: string
  subject: string
  categoryId: string
  priority: Priority
  status: TicketStatus
  /** Staff views add `sub2apiUserId`, `ticketCount` and `openCount` (a `RequesterSummary`). */
  requester: { id: string; email: string; username: string } & Partial<RequesterSummary>
  assignee: { id: string; username: string } | null
  context: Record<string, unknown> | null
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  firstResponseAt: number | null
  resolvedAt: number | null
  closedAt: number | null
  /** The requester's satisfaction rating (both views); null until rated. */
  rating: TicketRatingDto | null
  /** Staff views only; omitted for requesters. */
  sla?: TicketSlaDto
  /** Staff views only; omitted for requesters. Sorted case-insensitively. */
  tags?: string[]
}

export interface MessageDto {
  id: string
  kind: MessageKind
  body: string
  author: { id: string; username: string; isStaff: boolean } | null
  event: TicketEventPayload | null
  attachments: AttachmentDto[]
  createdAt: number
}

export interface Viewer {
  user: UserRow
  role: Role
}

export type TicketRow = Selectable<TicketsTable>
type MessageRow = Selectable<MessagesTable>

const num = (v: number | string | null): number | null => (v === null ? null : Number(v))

function parseJson<T>(s: string | null): T | null {
  if (s === null) return null
  try {
    return JSON.parse(s) as T
  } catch {
    return null
  }
}

/** Loads users by id in D1-safe chunks (ids are de-duplicated). */
async function usersByIds(db: Db, ids: string[]) {
  const unique = [...new Set(ids)]
  const parts = await Promise.all(
    chunks(unique).map((part) =>
      db.selectFrom('users').selectAll().where('id', 'in', part).execute(),
    ),
  )
  return parts.flat()
}

function toSlaDto(r: TicketRow, now: number): TicketSlaDto {
  const t = {
    status: r.status as TicketStatus,
    firstResponseAt: num(r.firstResponseAt),
    firstResponseDueAt: num(r.firstResponseDueAt),
    resolvedAt: num(r.resolvedAt),
    resolveDueAt: num(r.resolveDueAt),
    slaPausedAt: num(r.slaPausedAt),
    closedAt: num(r.closedAt),
  }
  return {
    firstResponseDueAt: t.firstResponseDueAt,
    resolveDueAt: t.resolveDueAt,
    pausedAt: t.slaPausedAt,
    state: slaState(t, now),
  }
}

/** Tag names per ticket id, one (chunked) query; names sorted case-insensitively. */
async function tagsByTicket(db: Db, ticketIds: string[]): Promise<Map<string, string[]>> {
  const parts = await Promise.all(
    chunks([...new Set(ticketIds)]).map((part) =>
      db
        .selectFrom('ticketTags')
        .innerJoin('tags', 'tags.id', 'ticketTags.tagId')
        .select(['ticketTags.ticketId as ticketId', 'tags.name as name'])
        .where('ticketTags.ticketId', 'in', part)
        .orderBy('tags.nameLower')
        .execute(),
    ),
  )
  const out = new Map<string, string[]>()
  for (const r of parts.flat()) {
    const list = out.get(r.ticketId)
    if (list) list.push(r.name)
    else out.set(r.ticketId, [r.name])
  }
  return out
}

/** Ticket totals per requester: all tickets, and those not closed. One (chunked) query. */
async function requesterCounts(
  db: Db,
  requesterIds: string[],
): Promise<Map<string, { ticketCount: number; openCount: number }>> {
  const parts = await Promise.all(
    chunks([...new Set(requesterIds)]).map((part) =>
      db
        .selectFrom('tickets')
        .select([
          'requesterId',
          sql<number>`count(*)`.as('total'),
          sql<number>`coalesce(sum(case when status != 'closed' then 1 else 0 end), 0)`.as('open'),
        ])
        .where('requesterId', 'in', part)
        .groupBy('requesterId')
        .execute(),
    ),
  )
  return new Map(
    parts
      .flat()
      .map((r) => [r.requesterId, { ticketCount: Number(r.total), openCount: Number(r.open) }]),
  )
}

/**
 * Builds DTOs for a batch of rows with one (chunked) user lookup. `staffAt` (staff views only)
 * adds the SLA block (state evaluated at that time), tags and the requester summary: two more
 * (chunked) queries for the whole batch.
 */
export async function toTicketDtos(
  db: Db,
  rows: TicketRow[],
  opts: { staffAt?: number } = {},
): Promise<TicketDto[]> {
  const staff = opts.staffAt !== undefined
  const [users, tags, counts] = await Promise.all([
    usersByIds(
      db,
      rows.flatMap((r) => (r.assigneeId ? [r.requesterId, r.assigneeId] : [r.requesterId])),
    ),
    staff
      ? tagsByTicket(
          db,
          rows.map((r) => r.id),
        )
      : null,
    staff
      ? requesterCounts(
          db,
          rows.map((r) => r.requesterId),
        )
      : null,
  ])
  const byId = new Map(users.map((u) => [u.id, u]))
  return rows.map((r) => {
    const req = byId.get(r.requesterId)
    const asg = r.assigneeId ? byId.get(r.assigneeId) : undefined
    const summary = counts
      ? {
          sub2apiUserId: Number(req?.sub2apiUserId ?? 0),
          ...(counts.get(r.requesterId) ?? { ticketCount: 0, openCount: 0 }),
        }
      : {}
    return {
      id: r.id,
      number: Number(r.number),
      numberLabel: formatTicketNo(Number(r.number)),
      subject: r.subject,
      categoryId: r.categoryId,
      priority: r.priority as Priority,
      status: r.status as TicketStatus,
      requester: {
        id: r.requesterId,
        email: req?.email ?? '',
        username: req?.username ?? '',
        ...summary,
      },
      assignee: asg ? { id: asg.id, username: asg.username } : null,
      context: parseJson<Record<string, unknown>>(r.contextJson),
      createdAt: Number(r.createdAt),
      updatedAt: Number(r.updatedAt),
      lastActivityAt: Number(r.lastActivityAt),
      firstResponseAt: num(r.firstResponseAt),
      resolvedAt: num(r.resolvedAt),
      closedAt: num(r.closedAt),
      rating:
        r.rating === null
          ? null
          : { rating: Number(r.rating), comment: r.ratingComment, at: Number(r.ratedAt) },
      ...(opts.staffAt === undefined
        ? {}
        : { sla: toSlaDto(r, opts.staffAt), tags: tags?.get(r.id) ?? [] }),
    }
  })
}

/** Requesters never see SLA, tags or the requester summary; staff do. */
const dtoOptsFor = (viewer: Viewer, now: number) => (viewer.role === 'user' ? {} : { staffAt: now })

async function toMessageDtos(deps: AppDeps, rows: MessageRow[]): Promise<MessageDto[]> {
  const authors = await usersByIds(
    deps.db,
    rows.flatMap((r) => (r.authorId ? [r.authorId] : [])),
  )
  const staff = new Map<string, boolean>()
  for (const a of authors) {
    staff.set(a.id, (await resolveRole(deps.db, a, deps.env.BOOTSTRAP_ADMIN_EMAILS)) !== 'user')
  }
  const byId = new Map(authors.map((a) => [a.id, a]))
  const attachments = await attachmentsByMessage(
    deps,
    rows.filter((r) => r.kind !== 'event').map((r) => r.id),
  )
  return rows.map((m) => {
    const a = m.authorId ? byId.get(m.authorId) : undefined
    return {
      id: m.id,
      kind: m.kind as MessageKind,
      body: m.body,
      author: a ? { id: a.id, username: a.username, isStaff: staff.get(a.id) === true } : null,
      event: parseJson<TicketEventPayload>(m.eventJson),
      attachments: attachments.get(m.id) ?? [],
      createdAt: Number(m.createdAt),
    }
  })
}

const notFound = () => new AppError(404, 'TICKET_NOT_FOUND', 'Ticket not found')

/** Ticket numbers live in an int4 column on PostgreSQL; anything larger cannot exist. */
export const isTicketNumber = (n: number) => Number.isSafeInteger(n) && n >= 1 && n <= INT4_MAX

/** Parses a `:number` path segment; anything that cannot be a stored ticket number is a 404. */
export function parseTicketNumber(raw: string): number {
  if (!/^\d{1,15}$/.test(raw)) throw notFound()
  const n = Number(raw)
  if (!isTicketNumber(n)) throw notFound()
  return n
}

/**
 * Loads a ticket by its integer number (else 404, never 403). Users only see their own; agents
 * only what the visibility scope allows, plus tickets they requested themselves.
 */
export async function findVisible(
  deps: AppDeps,
  viewer: Viewer,
  number: number,
): Promise<TicketRow> {
  if (!isTicketNumber(number)) throw notFound()
  const row = await deps.db
    .selectFrom('tickets')
    .selectAll()
    .where('number', '=', number)
    .executeTakeFirst()
  if (!row) throw notFound()
  if (row.requesterId === viewer.user.id) return row
  if (viewer.role === 'user') throw notFound()
  await assertVisible(deps, { userId: viewer.user.id, role: viewer.role }, row)
  return row
}

export async function createTicket(
  deps: AppDeps,
  requester: UserRow,
  body: CreateTicketBody,
  remoteIp: string | null = null,
): Promise<TicketDto> {
  const { db } = deps
  const now = deps.now()
  const limits = await getLimits(deps)
  // Validation first: a request that is refused as invalid does not use up the hourly quota.
  const cat = await db
    .selectFrom('categories')
    .select('id')
    .where('id', '=', body.categoryId)
    .where('active', '=', 1)
    .executeTakeFirst()
  if (!cat) throw new AppError(422, 'CATEGORY_INVALID', 'Category does not exist or is inactive')
  const attachmentIds = [...new Set(body.attachmentIds)]
  await validateAttachmentIds(deps, requester.id, attachmentIds)
  const open = await db
    .selectFrom('tickets')
    .select((eb) => eb.fn.countAll().as('n'))
    .where('requesterId', '=', requester.id)
    .where('status', '!=', 'closed')
    .executeTakeFirstOrThrow()
  if (Number(open.n) >= limits.maxOpenTickets) {
    throw new AppError(
      409,
      'TOO_MANY_OPEN',
      'Too many open tickets, close some before creating more',
    )
  }
  // Human check, then quota: neither a refused token nor a full queue uses up the hourly quota.
  await verifyTurnstile(deps, body.turnstileToken, remoteIp, limits)
  await checkRateLimit(db, deps.dialect, `create:${requester.id}`, limits.ticketsPerHour, HOUR, now)

  const dues = slaOnCreate(now, body.priority, await getSlaContext(deps))
  // Category default assignee, else round robin when enabled; created `open` either way.
  const assignee = await pickAssignee(deps, body.categoryId)
  const assigneeId = assignee?.id ?? null
  // Separate statement (ruling R4): a failed insert below leaves a gap in numbering, which is fine.
  const counter = await db
    .updateTable('counters')
    .set({ value: sql<number>`value + 1` })
    .where('name', '=', 'ticket_number')
    .returning('value')
    .executeTakeFirstOrThrow()
  const number = Number(counter.value)

  const id = uuidv7()
  const messageId = uuidv7()
  const notify = await planNotifications(deps, {
    type: 'created',
    ticket: { id, requesterId: requester.id, assigneeId, status: 'open' },
    actor: requester,
    messageId,
    body: body.body,
  })
  await atomic(db, deps.dialect, [
    db
      .insertInto('tickets')
      .values({
        id,
        number,
        requesterId: requester.id,
        subject: body.subject,
        categoryId: body.categoryId,
        priority: body.priority,
        status: 'open',
        assigneeId,
        contextJson: body.context ? JSON.stringify(body.context) : null,
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        firstResponseAt: null,
        resolvedAt: null,
        closedAt: null,
        lastUserReplyAt: now,
        lastAgentReplyAt: null,
        firstResponseDueAt: dues.firstResponseDueAt,
        resolveDueAt: dues.resolveDueAt,
        statusChangedAt: now,
      })
      .compile(),
    db
      .insertInto('messages')
      .values({
        id: messageId,
        ticketId: id,
        authorId: requester.id,
        kind: 'public',
        body: body.body,
        eventJson: null,
        createdAt: now,
      })
      .compile(),
    ...linkQueries(db, attachmentIds, requester.id, id, messageId, now),
    ...(assignee
      ? [
          // How the ticket got its assignee: a system event (no author) on the timeline.
          db
            .insertInto('messages')
            .values({
              id: uuidv7(),
              ticketId: id,
              authorId: null,
              kind: 'event',
              body: '',
              eventJson: JSON.stringify({
                type: 'assignee',
                from: null,
                to: { id: assignee.id, username: assignee.username },
              } satisfies TicketEventPayload),
              createdAt: now,
            })
            .compile(),
          assignedStampQuery(db, assignee.id, now),
        ]
      : []),
    ...eventInsertQueries(db, notify, { messageId }),
  ])
  const row = await db
    .selectFrom('tickets')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
  return (await toTicketDtos(db, [row]))[0] as TicketDto
}

export async function listTicketsFor(
  deps: AppDeps,
  userId: string,
  q: { status?: TicketStatus; page: number; pageSize: number },
): Promise<{ items: TicketDto[]; total: number; page: number; pageSize: number }> {
  const { db } = deps
  let base = db.selectFrom('tickets').where('requesterId', '=', userId)
  if (q.status) base = base.where('status', '=', q.status)
  const total = await base.select((eb) => eb.fn.countAll().as('n')).executeTakeFirstOrThrow()
  const rows = await base
    .selectAll()
    .orderBy('lastActivityAt', 'desc')
    .orderBy('number', 'desc')
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize)
    .execute()
  return {
    items: await toTicketDtos(db, rows),
    total: Number(total.n),
    page: q.page,
    pageSize: q.pageSize,
  }
}

export async function getTicketFor(
  deps: AppDeps,
  viewer: Viewer,
  number: number,
): Promise<{ ticket: TicketDto; messages: MessageDto[] }> {
  const row = await findVisible(deps, viewer, number)
  let q = deps.db.selectFrom('messages').selectAll().where('ticketId', '=', row.id)
  if (viewer.role === 'user') q = q.where('kind', '!=', 'internal')
  const msgs = await q.orderBy('createdAt', 'asc').orderBy('id', 'asc').execute()
  return {
    ticket: (await toTicketDtos(deps.db, [row], dtoOptsFor(viewer, deps.now())))[0] as TicketDto,
    messages: await toMessageDtos(deps, msgs),
  }
}

const changed = () =>
  new AppError(409, 'TICKET_CHANGED', 'Ticket was modified concurrently, please reload')

/** Ticket state a guarded insert depends on; `updated_at = now` is always part of it. */
export interface TicketGuard {
  ticketId: string
  now: number
  status: TicketStatus
  priority?: Priority
  categoryId?: string
  /** `null` means "must be unassigned"; omitted means "do not check". */
  assigneeId?: string | null
}

/**
 * SQL condition that is true only if the guarded ticket UPDATE just before it in the same batch won.
 * D1 cannot branch on an affected-row count mid-batch, so dependent inserts re-check the new state.
 */
export function ticketGuardSql(g: TicketGuard) {
  const parts = [sql`id = ${g.ticketId}`, sql`status = ${g.status}`, sql`updated_at = ${g.now}`]
  if (g.priority !== undefined) parts.push(sql`priority = ${g.priority}`)
  if (g.categoryId !== undefined) parts.push(sql`category_id = ${g.categoryId}`)
  if (g.assigneeId === null) parts.push(sql`assignee_id is null`)
  else if (g.assigneeId !== undefined) parts.push(sql`assignee_id = ${g.assigneeId}`)
  return sql`exists (select 1 from tickets where ${sql.join(parts, sql` and `)})`
}

/** Message insert that only takes effect if `guard` holds. Casts keep PG parameter typing happy. */
export function guardedMessageInsert(db: Db, m: MessageRow, guard: TicketGuard): CompiledQuery {
  return sql`insert into messages (id, ticket_id, author_id, kind, body, event_json, created_at)
    select cast(${m.id} as text), cast(${m.ticketId} as text), cast(${m.authorId} as text),
      cast(${m.kind} as text), cast(${m.body} as text), cast(${m.eventJson} as text),
      cast(${m.createdAt} as bigint)
    where ${ticketGuardSql(guard)}`.compile(db)
}

function linkQueries(
  db: Db,
  ids: string[],
  uploaderId: string,
  ticketId: string,
  messageId: string,
  now: number,
): CompiledQuery[] {
  return ids.length === 0
    ? []
    : [linkAttachmentsQuery(db, { ids, uploaderId, ticketId, messageId, now })]
}

interface Change {
  next: TicketStatus
  now: number
  actor: UserRow
  /** Which side's public reply this is; null for internal notes and closes. */
  reply: 'user' | 'agent' | null
  /** Required when `slaNeedsContext` says so (see `loadSlaContext`). */
  sla: SlaContext | null
}

/**
 * Status bookkeeping for a status change: `status_changed_at`, `resolved_at` / `closed_at`.
 * Leaving resolved for anything but closed reopens the ticket, so `resolved_at` is cleared.
 */
export function statusColumns(
  prev: TicketStatus,
  next: TicketStatus,
  now: number,
): Record<string, number | string | null> {
  if (next === prev) return {}
  const set: Record<string, number | string | null> = { status: next, statusChangedAt: now }
  if (next === 'resolved') set.resolvedAt = now
  else if (prev === 'resolved' && next !== 'closed') set.resolvedAt = null
  if (next === 'closed') set.closedAt = now
  return set
}

/** SLA settings for a change, read (one query) only when the change needs them. */
async function loadSlaContext(
  deps: AppDeps,
  row: SlaRow,
  next: TicketStatus,
  priority: Priority,
): Promise<SlaContext | null> {
  return slaNeedsContext(row, { next, priority }) ? await getSlaContext(deps) : null
}

/**
 * Status-guarded ticket UPDATE (`WHERE status = <status we read>`) plus the conditional event insert.
 * Internal notes (no reply side, no status change) touch nothing on the ticket, so requesters
 * cannot infer staff-only activity from `updatedAt` / `lastActivityAt`.
 */
function ticketChangeQueries(db: Db, row: TicketRow, c: Change, eventId: string): CompiledQuery[] {
  const isChange = c.next !== row.status
  if (c.reply === null && !isChange) return []
  const set: Record<string, number | string | null> = {
    updatedAt: c.now,
    lastActivityAt: c.now,
  }
  if (c.reply === 'agent') {
    set.lastAgentReplyAt = c.now
    if (row.firstResponseAt === null) {
      set.firstResponseAt = c.now
      // One warning per deadline: the resolution deadline now counts and may warn on its own.
      if (row.resolveDueAt !== null) set.slaWarnedAt = null
    }
  }
  if (c.reply === 'user') set.lastUserReplyAt = c.now
  Object.assign(set, statusColumns(row.status as TicketStatus, c.next, c.now))
  const priority = row.priority as Priority
  const sla = slaQueries(row, { next: c.next, priority, now: c.now }, c.sla)
  Object.assign(set, sla)
  let update = db
    .updateTable('tickets')
    .set(set)
    .where('id', '=', row.id)
    .where('status', '=', row.status)
  // Deadlines were computed from the priority we read: a concurrent priority change must win.
  if (Object.keys(sla).length > 0) update = update.where('priority', '=', priority)
  const queries = [update.compile()]
  if (isChange) {
    const payload: TicketEventPayload = {
      type: 'status',
      from: row.status as TicketStatus,
      to: c.next,
    }
    queries.push(
      guardedMessageInsert(
        db,
        {
          id: eventId,
          ticketId: row.id,
          authorId: c.actor.id,
          kind: 'event',
          body: '',
          eventJson: JSON.stringify(payload),
          createdAt: c.now,
        },
        { ticketId: row.id, now: c.now, status: c.next },
      ),
    )
  }
  return queries
}

/** Test seam: runs after the ticket row is read and before the write batch. */
export interface WriteHooks {
  afterRead?: () => Promise<void>
}

export async function replyToTicket(
  deps: AppDeps,
  viewer: Viewer,
  number: number,
  body: ReplyBody,
  hooks: WriteHooks = {},
): Promise<{ ticket: TicketDto; message: MessageDto }> {
  const { db } = deps
  const row = await findVisible(deps, viewer, number)
  const isStaff = viewer.role !== 'user'
  if (!isStaff) {
    if (body.kind === 'internal') {
      throw new AppError(403, 'FORBIDDEN', 'Only staff can post internal notes')
    }
  }
  // Staff replying publicly on a ticket they requested themselves speak as the requester:
  // user_reply status rules, last_user_reply_at, no first response, staff get notified.
  const asAgent = isStaff && row.requesterId !== viewer.user.id
  const now = deps.now()
  const current = row.status as TicketStatus
  let next = current
  if (body.kind === 'public') {
    const ev: TicketEvent = asAgent
      ? { type: 'agent_reply', setStatus: body.setStatus }
      : { type: 'user_reply' }
    next = transition(current, ev, row.assigneeId !== null)
  }
  const attachmentIds = [...new Set(body.attachmentIds)]
  await validateAttachmentIds(deps, viewer.user.id, attachmentIds)
  if (!isStaff) {
    // After validation: a refused reply does not use up the hourly quota.
    const { repliesPerHour } = await getLimits(deps)
    await checkRateLimit(db, deps.dialect, `reply:${viewer.user.id}`, repliesPerHour, HOUR, now)
  }
  const msg: MessageRow = {
    id: uuidv7(),
    ticketId: row.id,
    authorId: viewer.user.id,
    kind: body.kind,
    body: body.body,
    eventJson: null,
    createdAt: now,
  }
  const updates = ticketChangeQueries(
    db,
    row,
    {
      next,
      now,
      actor: viewer.user,
      reply: body.kind === 'public' ? (asAgent ? 'agent' : 'user') : null,
      sla: await loadSlaContext(deps, row, next, row.priority as Priority),
    },
    uuidv7(),
  )
  const notify = await planNotifications(deps, {
    type: 'reply',
    ticket: row,
    actor: viewer.user,
    actorIsStaff: asAgent,
    kind: body.kind,
    nextStatus: next,
    messageId: msg.id,
    body: body.body,
  })
  await hooks.afterRead?.()
  // Internal notes have no ticket UPDATE to guard; they are plain inserts.
  const main =
    updates.length === 0
      ? db.insertInto('messages').values(msg).compile()
      : guardedMessageInsert(db, msg, { ticketId: row.id, now, status: next })
  // Order matters: the guarded UPDATE must precede the inserts that depend on it.
  // The link and notification events go last: they only take effect if the message above landed.
  await atomic(db, deps.dialect, [
    ...updates.slice(0, 1),
    main,
    ...updates.slice(1),
    ...linkQueries(db, attachmentIds, viewer.user.id, row.id, msg.id, now),
    ...eventInsertQueries(db, notify, { messageId: msg.id }),
  ])
  if (updates.length > 0) {
    const landed = await db
      .selectFrom('messages')
      .select('id')
      .where('id', '=', msg.id)
      .executeTakeFirst()
    if (!landed) throw changed()
  }
  const fresh = await db
    .selectFrom('tickets')
    .selectAll()
    .where('id', '=', row.id)
    .executeTakeFirstOrThrow()
  const [ticket] = await toTicketDtos(db, [fresh], dtoOptsFor(viewer, now))
  const [message] = await toMessageDtos(deps, [msg])
  return { ticket: ticket as TicketDto, message: message as MessageDto }
}

export async function closeTicket(
  deps: AppDeps,
  viewer: Viewer,
  number: number,
  hooks: WriteHooks = {},
): Promise<TicketDto> {
  const { db } = deps
  const row = await findVisible(deps, viewer, number)
  if (row.requesterId !== viewer.user.id) {
    throw new AppError(403, 'FORBIDDEN', 'Only the requester can close this ticket')
  }
  const now = deps.now()
  const next = transition(
    row.status as TicketStatus,
    { type: 'user_close' },
    row.assigneeId !== null,
  )
  const queries = ticketChangeQueries(
    db,
    row,
    {
      next,
      now,
      actor: viewer.user,
      reply: null,
      sla: await loadSlaContext(deps, row, next, row.priority as Priority),
    },
    uuidv7(),
  )
  await hooks.afterRead?.()
  await atomic(db, deps.dialect, queries)
  const fresh = await db
    .selectFrom('tickets')
    .selectAll()
    .where('id', '=', row.id)
    .executeTakeFirstOrThrow()
  if (fresh.status !== 'closed' || Number(fresh.closedAt) !== now) throw changed()
  return (await toTicketDtos(db, [fresh], dtoOptsFor(viewer, now)))[0] as TicketDto
}

/**
 * The requester reopens a resolved ticket: back to in_progress when assigned, else open, with
 * `resolved_at` cleared. Same write path as close (status bookkeeping, SLA columns, status event),
 * plus a `user_replied` notification for staff. Returns the requester's detail view, like
 * `getTicketFor`.
 */
export async function reopenTicket(
  deps: AppDeps,
  actor: Viewer,
  number: number,
  hooks: WriteHooks = {},
): Promise<{ ticket: TicketDto; messages: MessageDto[] }> {
  const { db } = deps
  const row = await findVisible(deps, actor, number)
  if (row.requesterId !== actor.user.id) {
    throw new AppError(403, 'FORBIDDEN', 'Only the requester can reopen this ticket')
  }
  const now = deps.now()
  const next = transition(
    row.status as TicketStatus,
    { type: 'user_reopen' },
    row.assigneeId !== null,
  )
  const queries = ticketChangeQueries(
    db,
    row,
    {
      next,
      now,
      actor: actor.user,
      reply: null,
      sla: await loadSlaContext(deps, row, next, row.priority as Priority),
    },
    uuidv7(),
  )
  // Ruling T4-1: staff hear about a reopen like a user reply (assignee, else newTicket staff).
  const notify = await planNotifications(deps, {
    type: 'reopen',
    ticket: row,
    actor: actor.user,
    nextStatus: next,
  })
  await hooks.afterRead?.()
  await atomic(db, deps.dialect, [
    ...queries,
    ...eventInsertQueries(db, notify, {
      where: ticketGuardSql({ ticketId: row.id, now, status: next }),
    }),
  ])
  const fresh = await db
    .selectFrom('tickets')
    .select(['status', 'statusChangedAt'])
    .where('id', '=', row.id)
    .executeTakeFirstOrThrow()
  if (fresh.status !== next || Number(fresh.statusChangedAt) !== now) throw changed()
  return await getTicketFor(deps, actor, number)
}

const ASSIGNEE_INVALID = () =>
  new AppError(422, 'ASSIGNEE_INVALID', 'Assignee must be an active agent or admin')

async function assertAssignable(deps: AppDeps, id: string): Promise<UserRow> {
  const u = await deps.db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst()
  if (u?.status !== 'active') throw ASSIGNEE_INVALID()
  const role = await resolveRole(deps.db, u, deps.env.BOOTSTRAP_ADMIN_EMAILS)
  if (role !== 'agent' && role !== 'admin') throw ASSIGNEE_INVALID()
  return u
}

const PRIORITY_RANK = sql<number>`case priority when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end`

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`)

export async function listQueue(
  deps: AppDeps,
  viewer: Viewer,
  q: QueueQuery,
): Promise<{
  items: TicketDto[]
  total: number
  page: number
  pageSize: number
  counts: { unassigned: number; mine: number; waiting: number; sla_risk: number; all: number }
}> {
  const { db } = deps
  const now = deps.now()
  const visible = visibleTo(
    { userId: viewer.user.id, role: viewer.role },
    await getWorkspaceSettings(deps),
  )
  const unassigned = sql<boolean>`assignee_id is null and status not in ('resolved', 'closed')`
  const mine = sql<boolean>`assignee_id = ${viewer.user.id} and status != 'closed'`
  const waiting = sql<boolean>`status = 'waiting_user'`
  // Same rule as slaState's at_risk / breached: an open deadline within the window or passed.
  // Paused (waiting_user) and finished (resolved / closed) tickets are never at risk.
  const riskBy = now + SLA_RISK_WINDOW_MS
  const slaRisk = sql<boolean>`status in ('open', 'in_progress') and (
    (first_response_at is null and first_response_due_at <= ${riskBy})
    or resolve_due_at <= ${riskBy})`

  let scoped = db.selectFrom('tickets')
  if (visible) scoped = scoped.where(visible)
  let base = scoped
  if (q.view === 'unassigned') base = base.where(unassigned)
  else if (q.view === 'mine') base = base.where(mine)
  else if (q.view === 'waiting') base = base.where(waiting)
  else if (q.view === 'sla_risk') base = base.where(slaRisk)
  if (q.status) base = base.where('status', '=', q.status)
  if (q.priority) base = base.where('priority', '=', q.priority)
  if (q.categoryId) base = base.where('categoryId', '=', q.categoryId)
  if (q.assigneeId) base = base.where('assigneeId', '=', q.assigneeId)
  if (q.createdFrom !== undefined) base = base.where('createdAt', '>=', q.createdFrom)
  if (q.createdTo !== undefined) base = base.where('createdAt', '<=', q.createdTo)
  const tag = q.tag?.trim().toLowerCase()
  if (tag) {
    base = base.where(
      sql<boolean>`exists (select 1 from ticket_tags tt join tags tg on tg.id = tt.tag_id
        where tt.ticket_id = tickets.id and tg.name_lower = ${tag})`,
    )
  }
  const term = q.q?.trim()
  if (term) {
    const m = /^#?(\d+)$/.exec(term)
    if (m) {
      const digits = m[1] as string
      // Out-of-range numbers match nothing (and must not reach an int4 comparison on PostgreSQL).
      const n = digits.length > 15 ? -1 : Number(digits)
      base = base.where('number', '=', isTicketNumber(n) ? n : -1)
    } else {
      // Staff-only search: message bodies include internal notes.
      const pat = `%${escapeLike(term)}%`
      base = base.where(
        sql<boolean>`(lower(subject) like lower(${pat}) escape '\\'
          or requester_id in (select id from users where lower(email) like lower(${pat}) escape '\\')
          or exists (select 1 from messages where messages.ticket_id = tickets.id
            and lower(messages.body) like lower(${pat}) escape '\\'))`,
      )
    }
  }

  const rows = await base
    .selectAll()
    .orderBy(PRIORITY_RANK)
    .orderBy('lastActivityAt', 'asc')
    .orderBy('number', 'asc')
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize)
    .execute()
  // The filtered total rides along with the per-view counts (which ignore filters): one query.
  const c = await scoped
    .select([
      base.select((eb) => eb.fn.countAll().as('n')).as('total'),
      sql<number>`coalesce(sum(case when ${unassigned} then 1 else 0 end), 0)`.as('unassigned'),
      sql<number>`coalesce(sum(case when ${mine} then 1 else 0 end), 0)`.as('mine'),
      sql<number>`coalesce(sum(case when ${waiting} then 1 else 0 end), 0)`.as('waiting'),
      sql<number>`coalesce(sum(case when ${slaRisk} then 1 else 0 end), 0)`.as('slaRisk'),
      sql<number>`count(*)`.as('all'),
    ])
    .executeTakeFirstOrThrow()
  return {
    items: await toTicketDtos(db, rows, { staffAt: now }),
    total: Number(c.total),
    page: q.page,
    pageSize: q.pageSize,
    counts: {
      unassigned: Number(c.unassigned),
      mine: Number(c.mine),
      waiting: Number(c.waiting),
      sla_risk: Number(c.slaRisk),
      all: Number(c.all),
    },
  }
}

export const ticketClosed = () =>
  new AppError(409, 'TICKET_CLOSED', 'Ticket is closed and can no longer be changed')

/** Ruling R11: closed is terminal for metadata too (status, priority, category, assignee, tags). */
export function assertNotClosed(row: Pick<TicketRow, 'status'>): void {
  if (row.status === 'closed') throw ticketClosed()
}

interface CategoryRef {
  id: string
  nameZh: string
  nameEn: string
}

/** What a patch reads besides the ticket row; bulk actions load it once for many tickets. */
export interface PatchLookups {
  /** Current and target categories by id, when the patch changes the category. */
  categories: Map<string, CategoryRef & { active: number }>
  /** Current and new assignees by id; the new one has passed `assertAssignable`. */
  users: Map<string, Pick<UserRow, 'id' | 'username'>>
  /** SLA settings; called (and read, once) only when a change needs them. */
  sla: () => Promise<SlaContext>
}

/**
 * Loads what `planPatch` needs for `body` applied to `rows`: at most one category query, the new
 * assignee check (422 ASSIGNEE_INVALID) and one query for the current assignees.
 */
export async function patchLookups(
  deps: AppDeps,
  rows: TicketRow[],
  body: AgentPatchBody,
): Promise<PatchLookups> {
  const { db } = deps
  const categories = new Map<string, CategoryRef & { active: number }>()
  const to = body.categoryId
  if (to !== undefined && rows.some((r) => r.categoryId !== to)) {
    const ids = [...new Set([to, ...rows.map((r) => r.categoryId)])]
    for (const part of chunks(ids)) {
      const found = await db
        .selectFrom('categories')
        .select(['id', 'nameZh', 'nameEn', 'active'])
        .where('id', 'in', part)
        .execute()
      for (const c of found) categories.set(c.id, { ...c, active: Number(c.active) })
    }
  }
  const users = new Map<string, Pick<UserRow, 'id' | 'username'>>()
  const asg = body.assigneeId
  if (asg !== undefined) {
    const moving = rows.filter((r) => r.assigneeId !== asg)
    if (asg !== null && moving.length > 0) {
      const u = await assertAssignable(deps, asg)
      users.set(u.id, u)
    }
    const prev = moving.flatMap((r) => (r.assigneeId ? [r.assigneeId] : []))
    for (const u of await usersByIds(db, prev)) users.set(u.id, u)
  }
  let sla: Promise<SlaContext> | null = null
  return { categories, users, sla: () => (sla ??= getSlaContext(deps)) }
}

/** One patch's write batch, before notifications. `guard` holds only if its ticket UPDATE won. */
export interface PatchPlan {
  queries: CompiledQuery[]
  guard: RawBuilder<unknown>
  /** Ids of the event messages and audit rows the batch writes (same order, one per change). */
  eventIds: string[]
  auditIds: string[]
  notify: NotifyInput
}

/**
 * Builds the guarded write for an agent patch (status via the state machine, priority, category,
 * assignee; status bookkeeping and SLA columns; one event and one audit row per change).
 * Returns null when nothing changes. Throws TICKET_CLOSED, CATEGORY_INVALID, INVALID_TRANSITION.
 */
export async function planPatch(
  db: Db,
  row: TicketRow,
  actor: UserRow,
  body: AgentPatchBody,
  lookups: PatchLookups,
  now: number,
): Promise<PatchPlan | null> {
  assertNotClosed(row)
  const prevStatus = row.status as TicketStatus
  const prevPriority = row.priority as Priority
  const nextPriority = body.priority ?? prevPriority

  let nextCategory = row.categoryId
  let catFrom: CategoryRef | null = null
  let catTo: CategoryRef | null = null
  if (body.categoryId !== undefined && body.categoryId !== row.categoryId) {
    const to = lookups.categories.get(body.categoryId)
    if (to?.active !== 1) {
      throw new AppError(422, 'CATEGORY_INVALID', 'Category does not exist or is inactive')
    }
    const from = lookups.categories.get(row.categoryId)
    catFrom = from ? { id: from.id, nameZh: from.nameZh, nameEn: from.nameEn } : null
    catTo = { id: to.id, nameZh: to.nameZh, nameEn: to.nameEn }
    nextCategory = to.id
  }

  let nextAssignee = row.assigneeId
  let asgFrom: { id: string; username: string } | null = null
  let asgTo: { id: string; username: string } | null = null
  if (body.assigneeId !== undefined && body.assigneeId !== row.assigneeId) {
    if (body.assigneeId !== null) {
      const u = lookups.users.get(body.assigneeId)
      if (!u) throw ASSIGNEE_INVALID()
      asgTo = { id: u.id, username: u.username }
    }
    if (row.assigneeId !== null) {
      const prev = lookups.users.get(row.assigneeId)
      asgFrom = { id: row.assigneeId, username: prev?.username ?? '' }
    }
    nextAssignee = body.assigneeId
  }

  // The transition sees the assignee as it will be after this patch, not as it was before.
  let nextStatus: TicketStatus = prevStatus
  if (body.status !== undefined) {
    nextStatus = transition(
      prevStatus,
      { type: 'agent_set_status', to: body.status },
      nextAssignee !== null,
    )
  }

  const changes: { payload: TicketEventPayload; audit: AuditEntry }[] = []
  const audit = (action: AuditAction, data: unknown): AuditEntry => ({
    actorId: actor.id,
    action,
    targetType: 'ticket',
    targetId: row.id,
    data,
  })
  if (nextStatus !== prevStatus) {
    const payload: TicketEventPayload = { type: 'status', from: prevStatus, to: nextStatus }
    changes.push({ payload, audit: audit('ticket.update', payload) })
  }
  if (nextPriority !== prevPriority) {
    const payload: TicketEventPayload = { type: 'priority', from: prevPriority, to: nextPriority }
    changes.push({ payload, audit: audit('ticket.update', payload) })
  }
  if (catTo) {
    const payload: TicketEventPayload = { type: 'category', from: catFrom, to: catTo }
    changes.push({ payload, audit: audit('ticket.update', payload) })
  }
  if (nextAssignee !== row.assigneeId) {
    const payload: TicketEventPayload = { type: 'assignee', from: asgFrom, to: asgTo }
    changes.push({ payload, audit: audit('ticket.assign', payload) })
  }
  if (changes.length === 0) return null

  const slaCtx = slaNeedsContext(row, { next: nextStatus, priority: nextPriority })
    ? await lookups.sla()
    : null
  const set: Record<string, number | string | null> = {
    updatedAt: now,
    lastActivityAt: now,
    priority: nextPriority,
    categoryId: nextCategory,
    assigneeId: nextAssignee,
    ...statusColumns(prevStatus, nextStatus, now),
    ...slaQueries(row, { next: nextStatus, priority: nextPriority, now }, slaCtx),
  }
  // Guard on everything this patch reads or changes, so a concurrent reply/close/patch makes it lose.
  let update = db
    .updateTable('tickets')
    .set(set)
    .where('id', '=', row.id)
    .where('status', '=', prevStatus)
    .where('priority', '=', prevPriority)
    .where('categoryId', '=', row.categoryId)
    .where('updatedAt', '=', row.updatedAt)
  update =
    row.assigneeId === null
      ? update.where('assigneeId', 'is', null)
      : update.where('assigneeId', '=', row.assigneeId)

  const after: TicketGuard = {
    ticketId: row.id,
    now,
    status: nextStatus,
    priority: nextPriority,
    categoryId: nextCategory,
    assigneeId: nextAssignee,
  }
  const guard = ticketGuardSql(after)
  const eventIds = changes.map(() => uuidv7())
  const auditIds = changes.map(() => uuidv7())
  const queries: CompiledQuery[] = [update.compile()]
  changes.forEach((ch, i) => {
    queries.push(
      guardedMessageInsert(
        db,
        {
          id: eventIds[i] as string,
          ticketId: row.id,
          authorId: actor.id,
          kind: 'event',
          body: '',
          eventJson: JSON.stringify(ch.payload),
          createdAt: now,
        },
        after,
      ),
      guardedAuditQuery(db, ch.audit, now, guard, auditIds[i]),
    )
  })
  return {
    queries,
    guard,
    eventIds,
    auditIds,
    notify: {
      type: 'patch',
      ticket: row,
      actor,
      assigneeChanged: nextAssignee !== row.assigneeId ? { to: nextAssignee } : null,
      nextStatus,
    },
  }
}

export async function patchTicket(
  deps: AppDeps,
  viewer: Viewer,
  number: number,
  body: AgentPatchBody,
  hooks: WriteHooks = {},
): Promise<TicketDto> {
  const { db } = deps
  const row = await findVisible(deps, viewer, number)
  assertNotClosed(row)
  const lookups = await patchLookups(deps, [row], body)
  const now = deps.now()
  const plan = await planPatch(db, row, viewer.user, body, lookups, now)
  if (!plan) return (await toTicketDtos(db, [row], { staffAt: now }))[0] as TicketDto

  const notify = await planNotifications(deps, plan.notify)
  const queries = [...plan.queries, ...eventInsertQueries(db, notify, { where: plan.guard })]
  await hooks.afterRead?.()
  await atomic(db, deps.dialect, queries)
  const landed = await db
    .selectFrom('messages')
    .select('id')
    .where('id', '=', plan.eventIds[0] as string)
    .executeTakeFirst()
  if (!landed) throw changed()
  const fresh = await db
    .selectFrom('tickets')
    .selectAll()
    .where('id', '=', row.id)
    .executeTakeFirstOrThrow()
  return (await toTicketDtos(db, [fresh], { staffAt: now }))[0] as TicketDto
}
