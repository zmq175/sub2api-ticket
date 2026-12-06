import type {
  CreateTicketBody as CreateTicketBodySchema,
  MessageKind,
  Priority,
  ReplyBody as ReplyBodySchema,
  Role,
  TicketEventPayload,
  TicketStatus,
} from '@sub2api-ticket/shared'
import { type CompiledQuery, type Selectable, sql } from 'kysely'
import type { z } from 'zod'
import { atomic } from '../db/atomic'
import type { Db, MessagesTable, TicketsTable } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { formatTicketNo, uuidv7 } from '../ids'
import { checkRateLimit } from './rate-limit'
import { type TicketEvent, transition } from './state-machine'
import { resolveRole, type UserRow } from './users'

type CreateTicketBody = z.infer<typeof CreateTicketBodySchema>
type ReplyBody = z.infer<typeof ReplyBodySchema>

const HOUR = 3_600_000
const MAX_OPEN = 10
const CREATE_PER_HOUR = 5
const REPLY_PER_HOUR = 60

export interface TicketDto {
  id: string
  number: number
  numberLabel: string
  subject: string
  categoryId: string
  priority: Priority
  status: TicketStatus
  requester: { id: string; email: string; username: string }
  assignee: { id: string; username: string } | null
  context: Record<string, unknown> | null
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  firstResponseAt: number | null
  resolvedAt: number | null
  closedAt: number | null
}

export interface MessageDto {
  id: string
  kind: MessageKind
  body: string
  author: { id: string; username: string; isStaff: boolean } | null
  event: TicketEventPayload | null
  createdAt: number
}

export interface Viewer {
  user: UserRow
  role: Role
}

type TicketRow = Selectable<TicketsTable>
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

/** Builds DTOs for a batch of rows with two user lookups total. */
export async function toTicketDtos(db: Db, rows: TicketRow[]): Promise<TicketDto[]> {
  const ids = [...new Set(rows.flatMap((r) => [r.requesterId, r.assigneeId ?? r.requesterId]))]
  const users =
    ids.length === 0
      ? []
      : await db
          .selectFrom('users')
          .select(['id', 'email', 'username'])
          .where('id', 'in', ids)
          .execute()
  const byId = new Map(users.map((u) => [u.id, u]))
  return rows.map((r) => {
    const req = byId.get(r.requesterId)
    const asg = r.assigneeId ? byId.get(r.assigneeId) : undefined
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
      },
      assignee: asg ? { id: asg.id, username: asg.username } : null,
      context: parseJson<Record<string, unknown>>(r.contextJson),
      createdAt: Number(r.createdAt),
      updatedAt: Number(r.updatedAt),
      lastActivityAt: Number(r.lastActivityAt),
      firstResponseAt: num(r.firstResponseAt),
      resolvedAt: num(r.resolvedAt),
      closedAt: num(r.closedAt),
    }
  })
}

async function toMessageDtos(deps: AppDeps, rows: MessageRow[]): Promise<MessageDto[]> {
  const authorIds = [...new Set(rows.flatMap((r) => (r.authorId ? [r.authorId] : [])))]
  const authors =
    authorIds.length === 0
      ? []
      : await deps.db.selectFrom('users').selectAll().where('id', 'in', authorIds).execute()
  const staff = new Map<string, boolean>()
  for (const a of authors) {
    staff.set(a.id, (await resolveRole(deps.db, a, deps.env.BOOTSTRAP_ADMIN_EMAILS)) !== 'user')
  }
  const byId = new Map(authors.map((a) => [a.id, a]))
  return rows.map((m) => {
    const a = m.authorId ? byId.get(m.authorId) : undefined
    return {
      id: m.id,
      kind: m.kind as MessageKind,
      body: m.body,
      author: a ? { id: a.id, username: a.username, isStaff: staff.get(a.id) === true } : null,
      event: parseJson<TicketEventPayload>(m.eventJson),
      createdAt: Number(m.createdAt),
    }
  })
}

const notFound = () => new AppError(404, 'TICKET_NOT_FOUND', 'Ticket not found')

/** Loads a ticket by its integer number; non-staff viewers only see their own (else 404, never 403). */
async function findVisible(db: Db, viewer: Viewer, number: number): Promise<TicketRow> {
  if (!Number.isSafeInteger(number) || number < 1) throw notFound()
  const row = await db
    .selectFrom('tickets')
    .selectAll()
    .where('number', '=', number)
    .executeTakeFirst()
  if (!row) throw notFound()
  if (viewer.role === 'user' && row.requesterId !== viewer.user.id) throw notFound()
  return row
}

export async function createTicket(
  deps: AppDeps,
  requester: UserRow,
  body: CreateTicketBody,
): Promise<TicketDto> {
  const { db } = deps
  const now = deps.now()
  await checkRateLimit(db, deps.dialect, `create:${requester.id}`, CREATE_PER_HOUR, HOUR, now)
  const open = await db
    .selectFrom('tickets')
    .select((eb) => eb.fn.countAll().as('n'))
    .where('requesterId', '=', requester.id)
    .where('status', '!=', 'closed')
    .executeTakeFirstOrThrow()
  if (Number(open.n) >= MAX_OPEN) {
    throw new AppError(
      409,
      'TOO_MANY_OPEN',
      'Too many open tickets, close some before creating more',
    )
  }
  const cat = await db
    .selectFrom('categories')
    .select('id')
    .where('id', '=', body.categoryId)
    .where('active', '=', 1)
    .executeTakeFirst()
  if (!cat) throw new AppError(422, 'CATEGORY_INVALID', 'Category does not exist or is inactive')

  // Separate statement (ruling R4): a failed insert below leaves a gap in numbering, which is fine.
  const counter = await db
    .updateTable('counters')
    .set({ value: sql<number>`value + 1` })
    .where('name', '=', 'ticket_number')
    .returning('value')
    .executeTakeFirstOrThrow()
  const number = Number(counter.value)

  const id = uuidv7()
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
        assigneeId: null,
        contextJson: body.context ? JSON.stringify(body.context) : null,
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        firstResponseAt: null,
        resolvedAt: null,
        closedAt: null,
        lastUserReplyAt: now,
        lastAgentReplyAt: null,
      })
      .compile(),
    db
      .insertInto('messages')
      .values({
        id: uuidv7(),
        ticketId: id,
        authorId: requester.id,
        kind: 'public',
        body: body.body,
        eventJson: null,
        createdAt: now,
      })
      .compile(),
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
  const row = await findVisible(deps.db, viewer, number)
  let q = deps.db.selectFrom('messages').selectAll().where('ticketId', '=', row.id)
  if (viewer.role === 'user') q = q.where('kind', '!=', 'internal')
  const msgs = await q.orderBy('createdAt', 'asc').orderBy('id', 'asc').execute()
  return {
    ticket: (await toTicketDtos(deps.db, [row]))[0] as TicketDto,
    messages: await toMessageDtos(deps, msgs),
  }
}

const changed = () =>
  new AppError(409, 'TICKET_CHANGED', 'Ticket was modified concurrently, please reload')

/**
 * Message insert that only takes effect if the guarded ticket UPDATE just before it in the same
 * batch won (status is now `status` and updated_at is `now`). D1 cannot branch on an affected-row
 * count mid-batch, so the dependency is expressed in SQL instead. Casts keep PG parameter typing happy.
 */
function guardedMessageInsert(db: Db, m: MessageRow, status: TicketStatus): CompiledQuery {
  return sql`insert into messages (id, ticket_id, author_id, kind, body, event_json, created_at)
    select cast(${m.id} as text), cast(${m.ticketId} as text), cast(${m.authorId} as text),
      cast(${m.kind} as text), cast(${m.body} as text), cast(${m.eventJson} as text),
      cast(${m.createdAt} as bigint)
    where exists (select 1 from tickets where id = ${m.ticketId} and status = ${status}
      and updated_at = ${m.createdAt})`.compile(db)
}

interface Change {
  next: TicketStatus
  now: number
  actor: UserRow
  /** Which side's public reply this is; null for internal notes and closes. */
  reply: 'user' | 'agent' | null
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
    if (row.firstResponseAt === null) set.firstResponseAt = c.now
  }
  if (c.reply === 'user') set.lastUserReplyAt = c.now
  if (isChange) {
    set.status = c.next
    if (c.next === 'resolved') set.resolvedAt = c.now
    if (c.next === 'closed') set.closedAt = c.now
  }
  const queries = [
    db
      .updateTable('tickets')
      .set(set)
      .where('id', '=', row.id)
      .where('status', '=', row.status)
      .compile(),
  ]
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
        c.next,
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
  const row = await findVisible(db, viewer, number)
  const isStaff = viewer.role !== 'user'
  if (!isStaff) {
    if (body.kind === 'internal') {
      throw new AppError(403, 'FORBIDDEN', 'Only staff can post internal notes')
    }
    await checkRateLimit(
      db,
      deps.dialect,
      `reply:${viewer.user.id}`,
      REPLY_PER_HOUR,
      HOUR,
      deps.now(),
    )
  }
  const now = deps.now()
  const current = row.status as TicketStatus
  let next = current
  if (body.kind === 'public') {
    const ev: TicketEvent = isStaff
      ? { type: 'agent_reply', setStatus: body.setStatus }
      : { type: 'user_reply' }
    next = transition(current, ev, row.assigneeId !== null)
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
      reply: body.kind === 'public' ? (isStaff ? 'agent' : 'user') : null,
    },
    uuidv7(),
  )
  await hooks.afterRead?.()
  // Internal notes have no ticket UPDATE to guard; they are plain inserts.
  const main =
    updates.length === 0
      ? db.insertInto('messages').values(msg).compile()
      : guardedMessageInsert(db, msg, next)
  // Order matters: the guarded UPDATE must precede the inserts that depend on it.
  await atomic(db, deps.dialect, [...updates.slice(0, 1), main, ...updates.slice(1)])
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
  const [ticket] = await toTicketDtos(db, [fresh])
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
  const row = await findVisible(db, viewer, number)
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
    { next, now, actor: viewer.user, reply: null },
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
  return (await toTicketDtos(db, [fresh]))[0] as TicketDto
}
