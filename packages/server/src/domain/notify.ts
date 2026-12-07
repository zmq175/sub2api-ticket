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

/**
 * `notification_events.payload_json`, read by the coalescer (Task 7) so it can render without
 * re-reading the message. `excerpt` only ever comes from a public message body.
 */
export interface NotificationPayload {
  /** The public message that triggered the event; null for patch-only events. */
  messageId: string | null
  /** Username of whoever acted. */
  actorName: string
  /** Plain-text excerpt (Markdown removed, ≤ 500 chars + `…`) of the public message; null if none. */
  excerpt: string | null
  /** Ticket status before the change (null on creation). */
  fromStatus: TicketStatus | null
  /** Ticket status after the change. */
  toStatus: TicketStatus
}

export interface PlannedEvent {
  ticketId: string
  recipientId: string
  kind: NotificationKind
  actorId: string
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
  /** The switch that must be on; null = always sent. */
  pref: keyof AllPrefs | null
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
 * `planNotifications` for many changes at once (bulk actions): the email switch, recipients and
 * their preferences are read once for all of them (≤ 3 queries plus one staff list if needed).
 * Returns one list per input, in input order.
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
  const drafts = await Promise.all(
    inputs.map((i) => (relevant(i) ? draftFor(i, () => (staff ??= listAssignees(deps))) : null)),
  )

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
  const prefs = await prefsByUser(
    deps.db,
    ids.filter((id) => reachable.has(id)),
  )

  const now = deps.now()
  return drafts.map((d, i) => {
    if (!d) return []
    const { ticket, actor } = inputs[i] as NotifyInput
    return d.candidates
      .filter((w) => reachable.has(w.recipientId))
      .filter((w) => w.pref === null || prefs.get(w.recipientId)?.[w.pref] !== false)
      .map((w) => ({
        ticketId: ticket.id,
        recipientId: w.recipientId,
        kind: w.kind,
        actorId: actor.id,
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
): Promise<{ candidates: Want[]; payload: NotificationPayload }> {
  const { ticket, actor } = input
  const prev = ticket.status as TicketStatus
  const wants: Want[] = []
  const toStaff = async (kind: NotificationKind, assigneePref: keyof AllPrefs) => {
    if (ticket.assigneeId) {
      wants.push({ recipientId: ticket.assigneeId, kind, pref: assigneePref })
    } else {
      for (const s of await staffList()) {
        wants.push({ recipientId: s.id, kind, pref: 'newTicket' })
      }
    }
  }
  const toRequester = (kind: NotificationKind) =>
    wants.push({
      recipientId: ticket.requesterId,
      kind,
      pref: kind === 'ticket_resolved' ? null : 'replies',
    })

  let messageId: string | null = null
  let excerpt: string | null = null
  let fromStatus: TicketStatus | null = prev
  let toStatus: TicketStatus = prev

  if (input.type === 'created') {
    messageId = input.messageId
    excerpt = notificationExcerpt(input.body)
    fromStatus = null
    await toStaff('ticket_created', 'userReply')
  } else if (input.type === 'reply') {
    messageId = input.messageId
    excerpt = notificationExcerpt(input.body)
    toStatus = input.nextStatus
    if (!input.actorIsStaff) {
      await toStaff('user_replied', 'userReply')
    } else if (toStatus === 'resolved' && prev !== 'resolved') {
      toRequester('ticket_resolved')
    } else if (toStatus === 'waiting_user') {
      toRequester('info_requested')
    } else {
      toRequester('agent_replied')
    }
  } else {
    toStatus = input.nextStatus
    const to = input.assigneeChanged?.to
    if (to) wants.push({ recipientId: to, kind: 'ticket_assigned', pref: 'assigned' })
    if (toStatus === 'resolved' && prev !== 'resolved') toRequester('ticket_resolved')
  }

  const seen = new Set<string>()
  const candidates = wants.filter((w) => {
    const key = `${w.recipientId}\u0000${w.kind}`
    if (w.recipientId === actor.id || seen.has(key)) return false
    seen.add(key)
    return true
  })
  return {
    candidates,
    payload: { messageId, actorName: actor.username, excerpt, fromStatus, toStatus },
  }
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
