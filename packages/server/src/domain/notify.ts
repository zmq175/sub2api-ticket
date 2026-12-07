import type { NotificationKind, TicketStatus } from '@sub2api-ticket/shared'
import { type CompiledQuery, type RawBuilder, sql } from 'kysely'
import { Lexer, type Token, type Tokens } from 'marked'
import { z } from 'zod'
import { chunks } from '../db/chunks'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { uuidv7 } from '../ids'
import { replyExcerpt } from '../mail/templates'
import { emailSwitchedOn, getEmailSettings } from './email-settings'
import { type AllPrefs, prefsByUser } from './prefs'
import { listAssignees, type UserRow } from './users'
import { isVisible } from './visibility'
import { getWorkspaceSettings } from './workspace-settings'

/**
 * `notification_events.payload_json`, read by the coalescer (Task 7) so it can render without
 * re-reading the message. `excerpt` only ever comes from a public message body.
 */
export interface NotificationPayload {
  /** The public message that triggered the event; null for patch-only events. */
  messageId: string | null
  /** Username of whoever acted; '' when the system acted (automation, auto-assignment). */
  actorName: string
  /** Plain-text excerpt (Markdown removed, ≤ 500 chars + `…`) of the public message; null if none. */
  excerpt: string | null
  /** Ticket status before the change (null on creation). */
  fromStatus: TicketStatus | null
  /** Ticket status after the change. */
  toStatus: TicketStatus
  /** Created with an automatic assignee: its `ticket_assigned` mail names the system as actor. */
  autoAssigned?: true
  /** `user_replied` sent for a reopen: there is no message to quote. */
  reopened?: true
  /** `sla_warning`: which deadline is close (or past). */
  sla?: { target: SlaTarget; overdue: boolean }
}

export type SlaTarget = 'first_response' | 'resolution'

export interface PlannedEvent {
  ticketId: string
  recipientId: string
  kind: NotificationKind
  /** null when the system acted. */
  actorId: string | null
  messageId: string | null
  payload: NotificationPayload
  createdAt: number
}

/** The ticket as read before the write. */
export interface NotifyTicket {
  id: string
  requesterId: string
  assigneeId: string | null
  status: string
}

export type NotifyInput =
  /** `ticket.assigneeId`: the assignee picked automatically at creation, or null. */
  | { type: 'created'; ticket: NotifyTicket; actor: UserRow; messageId: string; body: string }
  | {
      type: 'reply'
      ticket: NotifyTicket
      actor: UserRow
      actorIsStaff: boolean
      kind: 'public' | 'internal'
      nextStatus: TicketStatus
      messageId: string
      /** Raw message body; only read for public replies. */
      body: string
    }
  | {
      type: 'patch'
      ticket: NotifyTicket
      actor: UserRow
      /** Set when the patch changes the assignee. */
      assigneeChanged: { to: string | null } | null
      nextStatus: TicketStatus
    }
  /** The requester reopened a resolved ticket: staff hear about it like a user reply. */
  | { type: 'reopen'; ticket: NotifyTicket; actor: UserRow; nextStatus: TicketStatus }
  /** Automation resolved a ticket that waited on the user too long. */
  | { type: 'auto_resolved'; ticket: NotifyTicket }
  | { type: 'sla_warning'; ticket: NotifyTicket; target: SlaTarget; overdue: boolean }

const actorOf = (i: NotifyInput): UserRow | null => ('actor' in i ? i.actor : null)

// ---------------------------------------------------------------- excerpt

const BLOCK = new Set(['paragraph', 'heading', 'blockquote', 'list_item'])

function plainText(tokens: Token[]): string {
  let out = ''
  for (const t of tokens) {
    switch (t.type) {
      case 'space':
      case 'hr':
      case 'br':
        out += '\n'
        continue
      case 'code':
        out += `${(t as Tokens.Code).text}\n`
        continue
      case 'image':
        out += (t as Tokens.Image).text
        continue
      case 'list':
        out += (t as Tokens.List).items.map((i) => plainText(i.tokens)).join('\n')
        out += '\n'
        continue
      case 'table': {
        const tb = t as Tokens.Table
        for (const row of [tb.header, ...tb.rows]) {
          out += `${row.map((cell) => plainText(cell.tokens)).join(' ')}\n`
        }
        continue
      }
    }
    const children = (t as { tokens?: Token[] }).tokens
    if (children) {
      out += plainText(children)
      if (BLOCK.has(t.type)) out += '\n'
    } else {
      out += 'text' in t && typeof t.text === 'string' ? t.text : t.raw
    }
  }
  return out
}

/** Message body with Markdown markup removed, cut to the first 500 characters. */
export function notificationExcerpt(body: string): string {
  const text = plainText(Lexer.lex(body))
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
  return replyExcerpt(text)
}

// ---------------------------------------------------------------- planning

/** Same rule as the sender: on, with a sending method chosen. No secrets are opened. */
export async function emailEnabled(deps: Pick<AppDeps, 'db'>): Promise<boolean> {
  return emailSwitchedOn(await getEmailSettings(deps))
}

const isEmail = (s: string) => !/[\r\n]/.test(s) && z.email().safeParse(s).success

interface Want {
  recipientId: string
  kind: NotificationKind
  /** Switches that must all be on; empty = always sent. */
  prefs: (keyof AllPrefs)[]
}

interface Draft {
  candidates: Want[]
  payload: NotificationPayload
  /** Staff mail for the assignee: who hears instead if the assignee cannot be reached. */
  fallback: { assigneeId: string; kind: NotificationKind; prefs: (keyof AllPrefs)[] } | null
}

/**
 * Who should hear about a ticket change, decided before the write batch is built.
 * Returns [] when email is off. The actor, inactive users and users without a usable address are
 * dropped; one event per (recipient, kind).
 */
export async function planNotifications(
  deps: AppDeps,
  input: NotifyInput,
): Promise<PlannedEvent[]> {
  return (await planNotificationsMany(deps, [input]))[0] ?? []
}

/**
 * `planNotifications` for many changes at once (bulk actions, automation): the email switch,
 * recipients and their preferences are read once for all of them (≤ 3 queries plus one staff
 * list and the workspace settings if needed). Staff mail meant for an assignee who cannot be
 * reached (inactive, no usable address) goes to the staff who get new-ticket mail and can see the
 * ticket instead. Returns one list per input, in input order.
 */
export async function planNotificationsMany(
  deps: AppDeps,
  inputs: NotifyInput[],
): Promise<PlannedEvent[][]> {
  const none = () => inputs.map((): PlannedEvent[] => [])
  const relevant = (i: NotifyInput) => !(i.type === 'reply' && i.kind === 'internal')
  if (!inputs.some(relevant)) return none()
  if (!(await emailEnabled(deps))) return none()

  let staff: Promise<Awaited<ReturnType<typeof listAssignees>>> | null = null
  const staffList = () => (staff ??= listAssignees(deps))
  const drafts = await Promise.all(inputs.map((i) => (relevant(i) ? draftFor(i, staffList) : null)))

  const ids = [...new Set(drafts.flatMap((d) => d?.candidates.map((w) => w.recipientId) ?? []))]
  if (ids.length === 0) return none()
  const users = (
    await Promise.all(
      chunks(ids).map((part) =>
        deps.db
          .selectFrom('users')
          .select(['id', 'email', 'status'])
          .where('id', 'in', part)
          .execute(),
      ),
    )
  ).flat()
  const reachable = new Set(
    users.filter((u) => u.status === 'active' && isEmail(u.email)).map((u) => u.id),
  )

  const lost = drafts.filter(
    (d): d is Draft & { fallback: NonNullable<Draft['fallback']> } =>
      d?.fallback != null && !reachable.has(d.fallback.assigneeId),
  )
  if (lost.length > 0) {
    // listAssignees returns active users only.
    const [list, workspace] = await Promise.all([staffList(), getWorkspaceSettings(deps)])
    for (const s of list) if (isEmail(s.email)) reachable.add(s.id)
    for (const d of lost) {
      const { assigneeId, kind, prefs } = d.fallback
      // The mail can quote the user: only staff who can see the ticket (under restricted
      // visibility, a ticket assigned to someone else is visible to admins only).
      const seeing = list.filter((s) =>
        isVisible({ userId: s.id, role: s.role }, workspace, { assigneeId }),
      )
      d.candidates.push(...seeing.map((s) => ({ recipientId: s.id, kind, prefs })))
    }
  }

  const prefs = await prefsByUser(
    deps.db,
    [...new Set(drafts.flatMap((d) => d?.candidates.map((w) => w.recipientId) ?? []))].filter(
      (id) => reachable.has(id),
    ),
  )

  const now = deps.now()
  return drafts.map((d, i) => {
    if (!d) return []
    const input = inputs[i] as NotifyInput
    const actorId = actorOf(input)?.id ?? null
    const seen = new Set<string>()
    return d.candidates
      .filter((w) => {
        const key = `${w.recipientId}\u0000${w.kind}`
        if (w.recipientId === actorId || seen.has(key)) return false
        seen.add(key)
        return reachable.has(w.recipientId)
      })
      .filter((w) => w.prefs.every((p) => prefs.get(w.recipientId)?.[p] !== false))
      .map((w) => ({
        ticketId: input.ticket.id,
        recipientId: w.recipientId,
        kind: w.kind,
        actorId,
        messageId: d.payload.messageId,
        payload: d.payload,
        createdAt: now,
      }))
  })
}

/** Recipients (before reachability and preference checks) and the payload for one change. */
async function draftFor(
  input: NotifyInput,
  staffList: () => Promise<{ id: string }[]>,
): Promise<Draft> {
  const { ticket } = input
  const actor = actorOf(input)
  const prev = ticket.status as TicketStatus
  const wants: Want[] = []
  let fallback: Draft['fallback'] = null
  /** To the assignee (with `assigneePrefs`), else to all staff (with `staffPrefs`). */
  const toStaff = async (
    kind: NotificationKind,
    assigneePrefs: (keyof AllPrefs)[],
    staffPrefs: (keyof AllPrefs)[],
  ) => {
    if (ticket.assigneeId) {
      wants.push({ recipientId: ticket.assigneeId, kind, prefs: assigneePrefs })
      fallback = { assigneeId: ticket.assigneeId, kind, prefs: staffPrefs }
    } else {
      for (const s of await staffList()) {
        wants.push({ recipientId: s.id, kind, prefs: staffPrefs })
      }
    }
  }
  const toRequester = (kind: NotificationKind) =>
    wants.push({
      recipientId: ticket.requesterId,
      kind,
      prefs: kind === 'ticket_resolved' ? [] : ['replies'],
    })

  const payload: NotificationPayload = {
    messageId: null,
    actorName: actor?.username ?? '',
    excerpt: null,
    fromStatus: prev,
    toStatus: prev,
  }

  if (input.type === 'created') {
    payload.messageId = input.messageId
    payload.excerpt = notificationExcerpt(input.body)
    payload.fromStatus = null
    if (ticket.assigneeId) {
      // Assigned automatically at creation: the assignee hears about it as an assignment made by
      // the system; nobody else is told about a ticket that already has an owner, unless the
      // assignee cannot be reached: then newTicket staff get the usual new-ticket mail.
      wants.push({ recipientId: ticket.assigneeId, kind: 'ticket_assigned', prefs: ['assigned'] })
      fallback = { assigneeId: ticket.assigneeId, kind: 'ticket_created', prefs: ['newTicket'] }
      payload.autoAssigned = true
    } else {
      await toStaff('ticket_created', ['userReply'], ['newTicket'])
    }
  } else if (input.type === 'reply') {
    payload.messageId = input.messageId
    payload.excerpt = notificationExcerpt(input.body)
    const toStatus = input.nextStatus
    payload.toStatus = toStatus
    if (!input.actorIsStaff) {
      await toStaff('user_replied', ['userReply'], ['newTicket'])
    } else if (toStatus === 'resolved' && prev !== 'resolved') {
      toRequester('ticket_resolved')
    } else if (toStatus === 'waiting_user' && prev !== 'waiting_user') {
      toRequester('info_requested')
    } else {
      toRequester('agent_replied')
    }
  } else if (input.type === 'patch') {
    const toStatus = input.nextStatus
    payload.toStatus = toStatus
    const to = input.assigneeChanged?.to
    if (to) wants.push({ recipientId: to, kind: 'ticket_assigned', prefs: ['assigned'] })
    if (toStatus === 'resolved' && prev !== 'resolved') toRequester('ticket_resolved')
  } else if (input.type === 'reopen') {
    payload.toStatus = input.nextStatus
    payload.reopened = true
    await toStaff('user_replied', ['userReply'], ['newTicket'])
  } else if (input.type === 'auto_resolved') {
    payload.toStatus = 'resolved'
    toRequester('ticket_resolved')
  } else {
    payload.sla = { target: input.target, overdue: input.overdue }
    await toStaff('sla_warning', ['slaWarning'], ['newTicket', 'slaWarning'])
  }

  return { candidates: wants, payload, fallback }
}

// ---------------------------------------------------------------- writing

/**
 * One guarded `INSERT … SELECT … WHERE <guard>` per event (≤ 15 bound parameters each), to be
 * appended at the END of the write batch:
 * - `{ messageId }`: the event lands only if that message landed earlier in the batch;
 * - `{ where }`: the same ticket guard the batch's other dependent inserts use (patch).
 * Casts keep PostgreSQL parameter typing happy.
 */
export function eventInsertQueries(
  db: Db,
  events: PlannedEvent[],
  guard: { messageId: string } | { where: RawBuilder<unknown> },
): CompiledQuery[] {
  const cond =
    'messageId' in guard
      ? sql`exists (select 1 from messages where id = cast(${guard.messageId} as text))`
      : guard.where
  return events.map((e) =>
    sql`insert into notification_events
        (id, ticket_id, recipient_id, kind, actor_id, message_id, payload_json, created_at)
      select cast(${uuidv7()} as text), cast(${e.ticketId} as text), cast(${e.recipientId} as text),
        cast(${e.kind} as text), cast(${e.actorId} as text), cast(${e.messageId} as text),
        cast(${JSON.stringify(e.payload)} as text), cast(${e.createdAt} as bigint)
      where ${cond}`.compile(db),
  )
}
