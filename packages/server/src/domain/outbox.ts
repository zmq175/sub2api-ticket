// Notification mail: coalescing notification events into outbox rows, delivering them with
// retries, the admin outbox, and the email health shown by /healthz. Workers-safe.
//
// Flow: ticket writes add `notification_events` (notify.ts) → `coalesceNotifications` renders one
// mail per (recipient, ticket) once the oldest unclaimed event is `coalesceSeconds` old and stores
// the finished message (subject, text, html, headers) in `email_outbox` → `deliverOutbox` sends
// pending rows. Delivery never re-renders.
import type {
  Locale,
  NotificationKind,
  NotificationSettings,
  OutboxDto,
  OutboxStatus,
  TemplateKind,
  TicketStatus,
} from '@sub2api-ticket/shared'
import { type CompiledQuery, type Selectable, sql } from 'kysely'
import { z } from 'zod'
import { atomic } from '../db/atomic'
import { chunks } from '../db/chunks'
import type { Db, EmailOutboxTable, NotificationEventsTable, UsersTable } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { formatTicketNo, uuidv7 } from '../ids'
import { isSafeAddress, LOGGED_ERROR_CHARS, MailError, type MailMessage } from '../mail/message'
import {
  DEFAULT_TEMPLATES,
  isLocale,
  isTemplateKind,
  listTemplates,
  renderTemplate,
  replyExcerpt,
  type TemplateText,
  templateVariables,
} from '../mail/templates'
import { createTransport, type MailTransport } from '../mail/transports'
import {
  LINK_TTL_MS,
  signTicketLink,
  signUnsubscribe,
  type UnsubscribePref,
} from '../security/ticket-link'
import { guardedAuditQuery } from './audit'
import {
  emailConfigProblem,
  emailSwitchedOn,
  notificationSettingsFrom,
  type ResolvedEmailConfig,
  resolveEmailConfig,
  type StoredEmailSettings,
} from './email-settings'
import { linkGenerationFrom } from './links'
import type { NotificationPayload } from './notify'
import { readSettingsJson } from './settings'
import { EMAIL_KEY, GENERAL_KEY, LINKS_KEY, NOTIFICATIONS_KEY } from './settings-keys'

const MINUTE = 60_000

/**
 * Sends per mail, the first one included (ruling R11): `attempts` counts failed sends and the 6th
 * failure ends in `failed`.
 */
export const MAX_ATTEMPTS = 6
/** Wait after the n-th failure: min(2^n, 360) minutes → 2, 4, 8, 16, 32 (then failed). */
const MAX_BACKOFF_MINUTES = 360
/** A claimed (`sending`) row goes back to `pending` if its run dies; one send is ≤ 45 s. */
const LEASE_MS = 10 * MINUTE
const MAX_ERROR_CHARS = 500
/** Events in one mail; more stay unclaimed and form the next mail on the next run. */
const MAX_EVENTS_PER_MAIL = 100
/** Digest lines quote at most this much of each reply. */
const DIGEST_EXCERPT_CHARS = 200

/**
 * `notification_events.outbox_id` of events claimed without a mail (recipient disabled, without a
 * usable address, or the ticket is gone). Never a real outbox id (those are UUIDv7).
 */
export const SKIPPED_OUTBOX_ID = 'skipped'

// ---------------------------------------------------------------- copy

const STATUS_LABEL: Record<Locale, Record<TicketStatus, string>> = {
  zh: {
    open: '待处理',
    in_progress: '处理中',
    waiting_user: '等待用户',
    resolved: '已解决',
    closed: '已关闭',
  },
  en: {
    open: 'Open',
    in_progress: 'In progress',
    waiting_user: 'Waiting on user',
    resolved: 'Resolved',
    closed: 'Closed',
  },
}

/** Digest line wording per event kind. */
const DESCRIBE: Record<Locale, Record<NotificationKind, string>> = {
  zh: {
    ticket_created: '创建了工单',
    user_replied: '回复了工单',
    agent_replied: '回复了工单',
    info_requested: '请求补充信息',
    ticket_resolved: '将工单标记为已解决',
    ticket_assigned: '将工单分配给了你',
    sla_warning: 'SLA 时限即将到期或已超时',
  },
  en: {
    ticket_created: 'opened the ticket',
    user_replied: 'replied',
    agent_replied: 'replied',
    info_requested: 'asked for more information',
    ticket_resolved: 'marked the ticket as resolved',
    ticket_assigned: 'assigned the ticket to you',
    sla_warning: 'the SLA deadline is close or has passed',
  },
}
const QUOTE_SEP: Record<Locale, string> = { zh: '：', en: ': ' }
/** Shown instead of an empty excerpt (a reply with attachments only). */
const NO_TEXT: Record<Locale, string> = { zh: '（仅包含附件）', en: '(attachments only)' }
/** Shown instead of an excerpt when the requester reopened the ticket (nothing to quote). */
const REOPENED: Record<Locale, string> = { zh: '（重新打开了工单）', en: '(reopened the ticket)' }
/** Who acted when nobody did: automation and automatic assignment (payload actorName ''). */
const SYSTEM_NAME: Record<Locale, string> = { zh: '系统', en: 'System' }
const SLA_TARGET: Record<Locale, Record<'first_response' | 'resolution', string>> = {
  zh: { first_response: '首次响应', resolution: '解决' },
  en: { first_response: 'first response', resolution: 'resolution' },
}
/** `sla.overdue` is this text when the deadline has passed, '' otherwise (for `{{#if}}`). */
const OVERDUE: Record<Locale, string> = { zh: '已超时', en: 'overdue' }

/** Kinds that go to staff; their links open the agent view. */
const STAFF_KINDS = new Set<string>([
  'ticket_created',
  'user_replied',
  'ticket_assigned',
  'sla_warning',
])

// ---------------------------------------------------------------- coalescing

type EventRow = Selectable<NotificationEventsTable>
type OutboxRow = Selectable<EmailOutboxTable>

interface TicketInfo {
  id: string
  number: number
  subject: string
  status: string
  assigneeId: string | null
}

/** Test seam: runs after a group is read and rendered, before its claim batch. */
export interface CoalesceHooks {
  afterRead?: (group: {
    recipientId: string
    ticketId: string
    eventIds: string[]
    /** The id the group's outbox row will get. */
    outboxId: string
  }) => Promise<void>
}

function payloadOf(e: EventRow): NotificationPayload | null {
  if (!e.payloadJson) return null
  try {
    const p = JSON.parse(e.payloadJson) as NotificationPayload
    return p && typeof p === 'object' ? p : null
  } catch {
    return null
  }
}

const usableAddress = (s: string) => isSafeAddress(s) && z.email().safeParse(s).success

/** The switch a List-Unsubscribe link for this event turns off; null = always sent. */
function prefFor(kind: string, recipientId: string, ticket: TicketInfo): UnsubscribePref | null {
  switch (kind) {
    case 'agent_replied':
    case 'info_requested':
      return 'replies'
    case 'ticket_assigned':
      return 'assigned'
    case 'sla_warning':
      return 'slaWarning'
    case 'ticket_created':
    case 'user_replied':
      // Mirrors planNotifications: the assignee hears via userReply, other staff (unassigned
      // ticket, or standing in for an unreachable assignee) via newTicket.
      return ticket.assigneeId === recipientId ? 'userReply' : 'newTicket'
    default:
      return null
  }
}

/** Effective notification settings plus the link generation the codes are signed for (null:
 *  the `links` row is unreadable, so mails carry the plain open-in-site link, no code). */
type MailSettings = NotificationSettings & { linkGeneration: number | null }

/** One query: notification settings (with the `general` overlay) and the link generation. */
async function getMailSettings(
  deps: Pick<AppDeps, 'db' | 'env' | 'logger' | 'now'>,
): Promise<MailSettings> {
  const unreadable = new Set<string>()
  const rows = await readSettingsJson(deps.db, [NOTIFICATIONS_KEY, GENERAL_KEY, LINKS_KEY], {
    unreadable,
  })
  return {
    ...notificationSettingsFrom(rows, deps.env),
    linkGeneration: linkGenerationFrom(deps, rows, unreadable),
  }
}

/** An absolute http(s) URL `renderTemplate` accepts as `link`, or the fallback. */
function safeLink(url: string, fallback: string): string {
  const u = url.replace(/\(/g, '%28').replace(/\)/g, '%29')
  return /^https?:\/\/[^\s()<>]+$/i.test(u) ? u : fallback
}

function mailKind(events: EventRow[]): TemplateKind {
  const first = events[0] as EventRow
  return events.length === 1 && isTemplateKind(first.kind) ? first.kind : 'digest'
}

function mailLocale(
  recipient: Pick<Selectable<UsersTable>, 'locale'>,
  notif: MailSettings,
): Locale {
  return recipient.locale && isLocale(recipient.locale) ? recipient.locale : notif.defaultLocale
}

interface RenderedMail {
  kind: TemplateKind
  locale: Locale
  subject: string
  text: string
  html: string
  headers: Record<string, string>
}

async function renderMail(
  deps: AppDeps,
  notif: MailSettings,
  recipient: Pick<Selectable<UsersTable>, 'id' | 'username' | 'locale'>,
  ticket: TicketInfo,
  events: EventRow[],
  now: number,
  templateFor: (kind: TemplateKind, locale: Locale) => TemplateText,
): Promise<RenderedMail> {
  const kind = mailKind(events)
  const locale = mailLocale(recipient, notif)
  const publicUrl = deps.env.PUBLIC_URL.replace(/\/+$/, '')
  const host = new URL(deps.env.PUBLIC_URL).hostname
  const secret = deps.env.APP_SECRET

  const staff = events.some((e) => STAFF_KINDS.has(e.kind))
  let link: string
  // The resolved mail's rating link: the ticket page scrolled to its rating form.
  let ratingLink: string
  if (notif.linksEnabled && notif.linkGeneration !== null) {
    const k = await signTicketLink(secret, {
      ticketId: ticket.id,
      userId: recipient.id,
      exp: now + LINK_TTL_MS,
      generation: notif.linkGeneration,
    })
    link = `${publicUrl}${staff ? '/agent' : ''}/t/${ticket.number}?k=${k}`
    ratingLink = `${link}#rate`
  } else {
    link = safeLink(notif.openInSiteUrl, publicUrl)
    ratingLink = link
  }

  const last = payloadOf(events.at(-1) as EventRow)
  const status = (last?.toStatus ?? ticket.status) as TicketStatus
  const firstPayload = payloadOf(events[0] as EventRow)
  // The system acted: automation (actorName ''), or the automatic assignment at creation.
  const actorName = (e: EventRow) => {
    const p = payloadOf(e)
    return p?.actorName === '' || (e.kind === 'ticket_assigned' && p?.autoAssigned)
      ? SYSTEM_NAME[locale]
      : (p?.actorName ?? '')
  }
  // Digest items are user text: renderTemplate flattens and escapes every part.
  const updateItems = events.map((e) => {
    const p = payloadOf(e)
    const desc =
      isTemplateKind(e.kind) && e.kind in DESCRIBE[locale]
        ? DESCRIBE[locale][e.kind as NotificationKind]
        : e.kind
    // A reply with attachments only (excerpt "") shows the same placeholder as single mails.
    const ex = p?.excerpt
      ? replyExcerpt(p.excerpt, DIGEST_EXCERPT_CHARS)
      : p?.excerpt === ''
        ? NO_TEXT[locale]
        : p?.reopened
          ? REOPENED[locale]
          : ''
    const parts = [actorName(e), ex ? `${desc}${QUOTE_SEP[locale]}${ex}` : desc]
    return parts.filter((x) => x !== '')
  })
  const all: Record<string, string> = {
    'site.name': notif.siteName,
    'ticket.no': formatTicketNo(ticket.number),
    'ticket.subject': ticket.subject,
    'ticket.status': STATUS_LABEL[locale][status] ?? status,
    link,
    'rating.link': ratingLink,
    'recipient.name': recipient.username,
    // `excerpt` may be "" (attachments only) or null: both show the placeholder. The resolved
    // mail quotes the resolving reply only when there is one (its template uses {{#if}}).
    'reply.excerpt': firstPayload?.excerpt
      ? firstPayload.excerpt
      : kind === 'ticket_resolved'
        ? ''
        : firstPayload?.reopened
          ? REOPENED[locale]
          : NO_TEXT[locale],
    'reply.author': actorName(events[0] as EventRow),
    'actor.name': actorName(events[0] as EventRow),
    'sla.target': firstPayload?.sla ? SLA_TARGET[locale][firstPayload.sla.target] : '',
    'sla.overdue': firstPayload?.sla?.overdue ? OVERDUE[locale] : '',
  }
  // Only the names this kind's template may use (templates.ts allow-list).
  const vars = Object.fromEntries(templateVariables(kind).map((v) => [v, all[v] ?? '']))
  // Footer by audience: staff mail (agent link) vs the requester's; resolved-only is a status notice.
  const footer = staff
    ? 'staff'
    : events.every((e) => e.kind === 'ticket_resolved')
      ? 'status'
      : 'requester'
  const rendered = renderTemplate(templateFor(kind, locale), vars, {
    kind,
    locale,
    updateItems,
    footer,
  })

  const thread = `<ticket-${ticket.id}@${host}>`
  const headers: Record<string, string> = { 'In-Reply-To': thread, References: thread }
  let pref: UnsubscribePref | null = null
  for (const e of [...events].reverse()) {
    pref = prefFor(e.kind, recipient.id, ticket)
    if (pref) break
  }
  if (pref) {
    const t = await signUnsubscribe(secret, recipient.id, pref)
    headers['List-Unsubscribe'] = `<${publicUrl}/unsubscribe?t=${t}>`
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click'
  }
  return { kind, locale, ...rendered, headers }
}

function claimQueries(db: Db, ids: string[], outboxId: string): CompiledQuery[] {
  return chunks(ids).map((part) =>
    db
      .updateTable('notificationEvents')
      .set({ outboxId })
      .where('id', 'in', part)
      .where('outboxId', 'is', null)
      .compile(),
  )
}

/**
 * Claims the events and creates the outbox row in one `atomic` batch (no interactive
 * transaction): claim (≤ 50 ids per statement) → insert only if every event was claimed by this
 * outbox id → release the claim if the insert did not happen. A concurrent coalescer that claimed
 * any of the events first leaves this batch with no row and no claim.
 */
function createOutboxBatch(
  db: Db,
  ids: string[],
  row: {
    id: string
    ticketId: string
    recipientId: string
    toEmail: string
    mail: RenderedMail
    now: number
  },
): CompiledQuery[] {
  const { id, mail, now } = row
  return [
    ...claimQueries(db, ids, id),
    sql`insert into email_outbox (id, kind, ticket_id, recipient_id, to_email, locale, subject,
        text_body, html_body, headers_json, status, next_attempt_at, created_at, updated_at)
      select cast(${id} as text), cast(${mail.kind} as text), cast(${row.ticketId} as text),
        cast(${row.recipientId} as text), cast(${row.toEmail} as text), cast(${mail.locale} as text),
        cast(${mail.subject} as text), cast(${mail.text} as text), cast(${mail.html} as text),
        cast(${JSON.stringify(mail.headers)} as text), cast(${'pending'} as text),
        cast(${now} as bigint), cast(${now} as bigint), cast(${now} as bigint)
      where (select count(*) from notification_events where outbox_id = cast(${id} as text))
        = cast(${ids.length} as bigint)`.compile(db),
    sql`update notification_events set outbox_id = null
      where outbox_id = cast(${id} as text)
        and not exists (select 1 from email_outbox where id = cast(${id} as text))`.compile(db),
  ]
}

/** Groups per run: D1 (Workers) stays inside the free plan's 50 queries per invocation. */
function defaultGroupLimit(deps: AppDeps): number {
  return deps.dialect === 'd1' ? 10 : 50
}

/** (recipient, ticket) pairs per OR-list query: 2 parameters each, well under D1's 100. */
const PAIR_CHUNK = 40

interface Group {
  recipientId: string
  ticketId: string
  events: EventRow[]
}

/**
 * Turns due notification events into outbox mails: one mail per (recipient, ticket) group whose
 * oldest unclaimed event is at least `coalesceSeconds` old. A single event uses its own template,
 * several use `digest`. A recipient who is disabled or has no usable address gets no mail; the
 * events are still claimed (outbox_id = SKIPPED_OUTBOX_ID) and counted as skipped, as is a group
 * that a concurrent run claimed first.
 *
 * Reads are set-based (settings, groups, events, users, tickets, templates: ~6 queries whatever
 * the group count), then one `atomic` batch per group and one final existence check:
 * about 7 + G queries for G groups.
 */
export async function coalesceNotifications(
  deps: AppDeps,
  opts: { limitGroups?: number } = {},
  hooks: CoalesceHooks = {},
): Promise<{ created: number; skipped: number }> {
  const { db } = deps
  const now = deps.now()
  const notif = await getMailSettings(deps)
  const cutoff = now - notif.coalesceSeconds * 1000
  const due = await db
    .selectFrom('notificationEvents')
    .select((eb) => ['recipientId', 'ticketId', eb.fn.min('createdAt').as('firstAt')])
    .where('outboxId', 'is', null)
    .groupBy(['recipientId', 'ticketId'])
    .having((eb) => eb(eb.fn.min('createdAt'), '<=', cutoff))
    .orderBy('firstAt')
    .orderBy('recipientId')
    .orderBy('ticketId')
    .limit(opts.limitGroups ?? defaultGroupLimit(deps))
    .execute()
  if (due.length === 0) return { created: 0, skipped: 0 }

  // All unclaimed events of the selected groups, in one query per 40 groups.
  const events = (
    await Promise.all(
      chunks(due, PAIR_CHUNK).map((part) =>
        db
          .selectFrom('notificationEvents')
          .selectAll()
          .where('outboxId', 'is', null)
          .where((eb) =>
            eb.or(
              part.map((g) =>
                eb.and([eb('recipientId', '=', g.recipientId), eb('ticketId', '=', g.ticketId)]),
              ),
            ),
          )
          .execute(),
      ),
    )
  ).flat()
  const byKey = new Map<string, EventRow[]>()
  for (const e of events) {
    const k = `${e.recipientId}\u0000${e.ticketId}`
    const list = byKey.get(k)
    if (list) list.push(e)
    else byKey.set(k, [e])
  }
  const order = (a: EventRow, b: EventRow) =>
    Number(a.createdAt) - Number(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const groups: Group[] = due.map((g) => ({
    recipientId: g.recipientId,
    ticketId: g.ticketId,
    events: (byKey.get(`${g.recipientId}\u0000${g.ticketId}`) ?? [])
      .sort(order)
      .slice(0, MAX_EVENTS_PER_MAIL),
  }))

  const [users, tickets, templates] = await Promise.all([
    inChunks([...new Set(groups.map((g) => g.recipientId))], (part) =>
      db
        .selectFrom('users')
        .select(['id', 'email', 'username', 'status', 'locale'])
        .where('id', 'in', part)
        .execute(),
    ),
    inChunks([...new Set(groups.map((g) => g.ticketId))], (part) =>
      db
        .selectFrom('tickets')
        .select(['id', 'number', 'subject', 'status', 'assigneeId'])
        .where('id', 'in', part)
        .execute(),
    ),
    listTemplates(db),
  ])
  const userById = new Map(users.map((u) => [u.id, u]))
  const ticketById = new Map(tickets.map((t) => [t.id, t]))
  const stored = new Map(templates.map((t) => [`${t.kind}/${t.locale}`, t]))
  const storedTemplate = (kind: TemplateKind, locale: Locale): TemplateText =>
    stored.get(`${kind}/${locale}`) ?? DEFAULT_TEMPLATES[kind][locale]
  const builtInTemplate = (kind: TemplateKind, locale: Locale): TemplateText =>
    DEFAULT_TEMPLATES[kind][locale]

  let skipped = 0
  const skipIds: string[] = []
  const createdIds: string[] = []
  for (const g of groups) {
    if (g.events.length === 0) {
      skipped++ // claimed by a concurrent run since the group query
      continue
    }
    const ids = g.events.map((e) => e.id)
    const recipient = userById.get(g.recipientId)
    const row = ticketById.get(g.ticketId)
    const reachable = recipient?.status === 'active' && usableAddress(recipient.email)
    if (!recipient || !reachable || !row) {
      skipIds.push(...ids)
      skipped++
      continue
    }
    const ticket: TicketInfo = { ...row, number: Number(row.number) }
    const mail = await renderWithFallback(deps, notif, recipient, ticket, g.events, now, [
      storedTemplate,
      builtInTemplate,
    ])
    if (!mail) {
      skipIds.push(...ids)
      skipped++
      continue
    }
    const outboxId = uuidv7()
    await hooks.afterRead?.({
      recipientId: g.recipientId,
      ticketId: g.ticketId,
      eventIds: ids,
      outboxId,
    })
    try {
      await atomic(
        db,
        deps.dialect,
        createOutboxBatch(db, ids, {
          id: outboxId,
          ticketId: ticket.id,
          recipientId: recipient.id,
          toEmail: recipient.email,
          mail,
          now,
        }),
      )
    } catch (err) {
      // One group must not stop the run: its batch rolled back, so its events stay unclaimed and
      // are tried again next run.
      deps.logger.error('notification group could not be stored; retried next run', {
        recipientId: recipient.id,
        ticketId: ticket.id,
        err,
      })
      skipped++
      continue
    }
    createdIds.push(outboxId)
  }
  if (skipIds.length > 0) {
    await atomic(db, deps.dialect, claimQueries(db, skipIds, SKIPPED_OUTBOX_ID))
  }
  // A batch whose guard failed (a concurrent run claimed an event first) left no row.
  const existing = await inChunks(createdIds, (part) =>
    db.selectFrom('emailOutbox').select('id').where('id', 'in', part).execute(),
  )
  const created = existing.length
  return { created, skipped: skipped + createdIds.length - created }
}

/** One query per 50 ids (D1 bound-parameter limit); none for an empty list. */
async function inChunks<T>(ids: string[], run: (part: string[]) => Promise<T[]>): Promise<T[]> {
  if (ids.length === 0) return []
  return (await Promise.all(chunks(ids).map(run))).flat()
}

/**
 * Renders with the stored template, then with the built-in one (a stored template that no longer
 * renders must not block the group forever). Null when neither renders: the caller claims the
 * events as skipped.
 */
async function renderWithFallback(
  deps: AppDeps,
  notif: MailSettings,
  recipient: Pick<Selectable<UsersTable>, 'id' | 'username' | 'locale'>,
  ticket: TicketInfo,
  events: EventRow[],
  now: number,
  sources: ((kind: TemplateKind, locale: Locale) => TemplateText)[],
): Promise<RenderedMail | null> {
  for (const [i, templateFor] of sources.entries()) {
    try {
      return await renderMail(deps, notif, recipient, ticket, events, now, templateFor)
    } catch (err) {
      deps.logger.error(
        i < sources.length - 1
          ? 'notification mail render failed; retrying with the built-in template'
          : 'notification mail render failed; events skipped',
        { recipientId: recipient.id, ticketId: ticket.id, kind: mailKind(events), err },
      )
    }
  }
  return null
}

// ---------------------------------------------------------------- health

export interface EmailHealth {
  lastOkAt: number | null
  lastErrorAt: number | null
  /** Secret-free text of the latest failure (configuration errors included). */
  lastError: string | null
}

const HEALTH_KEY = 'email_health'
/** Last known value per database (one per process on Node, per isolate on Workers). */
const healthCache = new WeakMap<Db, EmailHealth>()

function parseHealth(json: string | undefined): EmailHealth {
  const out: EmailHealth = { lastOkAt: null, lastErrorAt: null, lastError: null }
  if (!json) return out
  try {
    const v = JSON.parse(json) as Record<string, unknown>
    if (typeof v.lastOkAt === 'number') out.lastOkAt = v.lastOkAt
    if (typeof v.lastErrorAt === 'number') out.lastErrorAt = v.lastErrorAt
    if (typeof v.lastError === 'string') out.lastError = v.lastError
  } catch {
    // unreadable: treated as no history
  }
  return out
}

interface RunHealth {
  okAt: number | null
  errorAt: number | null
  last: 'ok' | 'error'
  error: string | null
}

const isFailing = (h: EmailHealth) =>
  h.lastErrorAt !== null && (h.lastOkAt === null || h.lastErrorAt > h.lastOkAt)

async function recordHealth(deps: AppDeps, run: RunHealth): Promise<void> {
  let prev = healthCache.get(deps.db)
  if (!prev) {
    const row = await deps.db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', HEALTH_KEY)
      .executeTakeFirst()
    prev = parseHealth(row?.valueJson)
  }
  const next: EmailHealth = {
    lastOkAt: run.okAt ?? prev.lastOkAt,
    lastErrorAt: run.errorAt ?? prev.lastErrorAt,
    lastError: run.error ?? prev.lastError,
  }
  // The run's final outcome wins a same-millisecond tie.
  if (run.last === 'ok' && next.lastOkAt !== null && next.lastErrorAt !== null) {
    if (next.lastOkAt <= next.lastErrorAt) next.lastOkAt = next.lastErrorAt + 1
  }
  if (run.last === 'error' && next.lastOkAt !== null && next.lastErrorAt !== null) {
    if (next.lastErrorAt <= next.lastOkAt) next.lastErrorAt = next.lastOkAt + 1
  }
  healthCache.set(deps.db, next)
  if (
    next.lastOkAt === prev.lastOkAt &&
    next.lastErrorAt === prev.lastErrorAt &&
    next.lastError === prev.lastError
  ) {
    return
  }
  const valueJson = JSON.stringify(next)
  const now = deps.now()
  await deps.db
    .insertInto('settings')
    .values({ key: HEALTH_KEY, valueJson, updatedAt: now })
    .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt: now }))
    .execute()
}

/** A due `pending` row older than this means nothing is delivering (no cron, dead scheduler). */
export const STALLED_AFTER_MS = 10 * MINUTE

/**
 * `/healthz` email field: `disabled` unless sending is on with a method chosen. `failing` when
 * - the settings cannot be used (incomplete, or a secret that no longer opens: APP_SECRET
 *   changed); the decrypt check is cached per value, so probes do not decrypt every time;
 * - the latest delivery attempt failed (configuration errors included) and none succeeded since;
 * - the oldest due `pending` row has waited more than 10 minutes and nothing was sent in the last
 *   10 minutes either: delivery is not running at all (e.g. a Workers deployment that kept only
 *   the old 15-minute cron, or a dead Node scheduler). A backlog that is draining (D1 sends ten a
 *   minute) keeps old rows waiting while sends succeed: that is not a stall.
 * Otherwise `ok`. At most two queries: one settings read (shared by every process, so it is right on
 * Workers whichever isolate delivered) and one indexed read of email_outbox (status,
 * next_attempt_at).
 */
export async function emailHealthState(
  deps: Pick<AppDeps, 'db' | 'env' | 'now'>,
): Promise<'disabled' | 'ok' | 'failing'> {
  const rows = await deps.db
    .selectFrom('settings')
    .select(['key', 'valueJson'])
    .where('key', 'in', [EMAIL_KEY, HEALTH_KEY])
    .execute()
  const get = (k: string) => rows.find((r) => r.key === k)?.valueJson
  let stored: StoredEmailSettings | null = null
  try {
    const v = JSON.parse(get(EMAIL_KEY) ?? 'null') as StoredEmailSettings | null
    stored = v && typeof v === 'object' ? v : null
  } catch {
    stored = null
  }
  if (!stored || !emailSwitchedOn(stored)) return 'disabled'
  if (await emailConfigProblem(deps.env.APP_SECRET, stored)) return 'failing'
  const health = parseHealth(get(HEALTH_KEY))
  if (isFailing(health)) return 'failing'
  const now = deps.now()
  if (health.lastOkAt !== null && health.lastOkAt >= now - STALLED_AFTER_MS) return 'ok'
  const oldest = await deps.db
    .selectFrom('emailOutbox')
    .select((eb) => eb.fn.min('nextAttemptAt').as('due'))
    .where('status', '=', 'pending')
    .executeTakeFirst()
  const due = oldest?.due === null || oldest?.due === undefined ? null : Number(oldest.due)
  if (due !== null && due < now - STALLED_AFTER_MS) return 'failing'
  return 'ok'
}

// ---------------------------------------------------------------- delivery

const errorText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === 'string' ? e : 'unknown error'

/** Single-line, ≤ 500 chars, with the configured secrets redacted (belt and braces: transport
 *  messages are already secret-free). */
function cleanError(message: string, cfg: ResolvedEmailConfig | null): string {
  let out = message
  for (const s of [cfg?.smtp?.password, cfg?.resendApiKey]) if (s) out = out.split(s).join('***')
  out = out.replace(/[^\x20-\x7e\u00a0-\uffff]+/g, ' ').trim()
  return out.length > MAX_ERROR_CHARS ? out.slice(0, MAX_ERROR_CHARS) : out
}

function parseHeaders(json: string): Record<string, string> {
  try {
    const v = JSON.parse(json) as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(v ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'),
    )
  } catch {
    return {}
  }
}

function toMessage(row: OutboxRow, cfg: ResolvedEmailConfig, host: string): MailMessage {
  return {
    from: { name: cfg.fromName, address: cfg.fromAddress },
    to: row.toEmail,
    replyTo: cfg.replyTo || undefined,
    subject: row.subject,
    text: row.textBody,
    html: row.htmlBody,
    messageId: `<${row.id}@${host}>`,
    headers: parseHeaders(row.headersJson),
  }
}

/** Default rows per run: Workers stay well inside the cron wall-clock budget (10 × 45 s). */
function defaultLimit(deps: AppDeps): number {
  return deps.dialect === 'd1' ? 10 : 50
}

/** Test seam: runs after the due rows are selected, before the first claim. */
export interface DeliverHooks {
  afterSelect?: () => Promise<void>
}

/** `last_error` of mail that was still undelivered when its links expired (ruling R17). */
export const EXPIRED_ERROR = 'expired: not delivered within 14 days, links in it no longer work'

/** A paused row (configuration error) is due again after this; no attempt is used. */
const PAUSE_MS = MINUTE

/**
 * Sends due `pending` rows, oldest first. Nothing is read beyond the settings (and nothing is
 * written) while sending is off: mail simply waits. Switched on but unusable (incomplete, or a
 * secret that no longer opens) only records the reason in health. Leases of crashed runs are
 * released first. Each row is claimed (`sending` + 10-minute lease) just before its send, and only
 * if it is still exactly what was selected (pending, due, same `attempts`), so an overlapping run
 * that already sent or rescheduled it wins and the row is never sent twice or early.
 *
 * Failures, by MailError kind (ruling R15):
 * - `config` (bad credentials, TLS, unreachable host, transport not available on this runtime):
 *   the run stops, the row goes back to `pending` without using an attempt (due again in a
 *   minute) and health turns `failing`. The rest of the queue is not touched.
 * - `transient`: back off min(2^attempts, 360) minutes (2, 4, 8, 16, 32); the 6th failure ends in
 *   `failed`.
 * - `permanent`: `failed` at once.
 *
 * Mail created more than 14 days ago (LINK_TTL_MS) is not sent: it is marked `failed` with
 * EXPIRED_ERROR in the same statement that releases stale leases. An admin can still resend it.
 *
 * Queries: config 1 + release/expire 1 + select 1 + 2 per row (claim, result) + health ≤ 2.
 */
export async function deliverOutbox(
  deps: AppDeps,
  opts: { limit?: number } = {},
  hooks: DeliverHooks = {},
): Promise<{ sent: number; retried: number; failed: number }> {
  const { db } = deps
  const result = { sent: 0, retried: 0, failed: 0 }
  const resolved = await resolveEmailConfig(deps)
  if (resolved.state === 'disabled') return result
  if (resolved.state === 'unusable') {
    // Switched on but unusable (e.g. APP_SECRET rotated): nothing is claimed; health says why.
    const at = deps.now()
    await recordHealth(deps, { okAt: null, errorAt: at, last: 'error', error: resolved.reason })
    return result
  }
  const cfg = resolved.config

  const start = deps.now()
  // One statement (no extra D1 query): release leases of crashed runs, and expire mail that was
  // not delivered within the link lifetime (its links no longer work) instead of sending it late.
  const cutoff = start - LINK_TTL_MS
  await sql`update email_outbox set
      status = case when created_at < cast(${cutoff} as bigint)
        then cast(${'failed'} as text) else cast(${'pending'} as text) end,
      next_attempt_at = case when created_at < cast(${cutoff} as bigint)
        then null else next_attempt_at end,
      last_error = case when created_at < cast(${cutoff} as bigint)
        then cast(${EXPIRED_ERROR} as text) else last_error end,
      lease_until = null,
      updated_at = cast(${start} as bigint)
    where (status = 'sending' and lease_until < cast(${start} as bigint))
      or (status = 'pending' and created_at < cast(${cutoff} as bigint))`.execute(db)
  const due = await db
    .selectFrom('emailOutbox')
    .selectAll()
    .where('status', '=', 'pending')
    .where('nextAttemptAt', '<=', start)
    .orderBy('nextAttemptAt')
    .orderBy('id')
    .limit(opts.limit ?? defaultLimit(deps))
    .execute()
  if (due.length === 0) return result
  await hooks.afterSelect?.()

  const host = new URL(deps.env.PUBLIC_URL).hostname
  let transport: MailTransport | null = null
  let transportError: MailError | null = null
  try {
    transport = createTransport(deps, cfg)
  } catch (e) {
    transportError = e instanceof MailError ? e : new MailError(errorText(e), true)
  }
  const run: RunHealth = { okAt: null, errorAt: null, last: 'ok', error: null }

  for (const row of due) {
    const now = deps.now()
    const attemptsBefore = Number(row.attempts)
    const claim = await db
      .updateTable('emailOutbox')
      .set({ status: 'sending', leaseUntil: now + LEASE_MS, updatedAt: now })
      .where('id', '=', row.id)
      .where('status', '=', 'pending')
      .where('nextAttemptAt', '<=', now)
      .where('attempts', '=', attemptsBefore)
      .executeTakeFirst()
    if (Number(claim.numUpdatedRows) === 0) continue

    let sent: { providerMessageId: string | null }
    try {
      if (transportError) throw transportError
      sent = await (transport as MailTransport).send(toMessage(row, cfg, host))
    } catch (e) {
      const done = deps.now()
      const kind = e instanceof MailError ? e.kind : 'transient'
      const lastError = cleanError(
        e instanceof MailError ? e.message : `unexpected error: ${errorText(e)}`,
        cfg,
      )
      run.errorAt = done
      run.last = 'error'
      run.error = lastError
      if (kind === 'config') {
        // The setup is broken, not this mail: put it back as it was and stop the run.
        await db
          .updateTable('emailOutbox')
          .set({
            status: 'pending',
            nextAttemptAt: done + PAUSE_MS,
            leaseUntil: null,
            lastError,
            updatedAt: done,
          })
          .where('id', '=', row.id)
          .execute()
        deps.logger.warn('email delivery paused: configuration error', {
          outboxId: row.id,
          error: lastError.slice(0, LOGGED_ERROR_CHARS),
        })
        break
      }
      const attempts = attemptsBefore + 1
      const giveUp = kind === 'permanent' || attempts >= MAX_ATTEMPTS
      await db
        .updateTable('emailOutbox')
        .set({
          status: giveUp ? 'failed' : 'pending',
          attempts,
          nextAttemptAt: giveUp
            ? null
            : done + Math.min(2 ** attempts, MAX_BACKOFF_MINUTES) * MINUTE,
          leaseUntil: null,
          lastError,
          updatedAt: done,
        })
        .where('id', '=', row.id)
        .execute()
      if (giveUp) result.failed++
      else result.retried++
      deps.logger.warn('email delivery failed', {
        outboxId: row.id,
        attempts,
        permanent: kind === 'permanent',
        error: lastError.slice(0, LOGGED_ERROR_CHARS),
      })
      continue
    }

    const done = deps.now()
    try {
      await db
        .updateTable('emailOutbox')
        .set({
          status: 'sent',
          sentAt: done,
          providerMessageId: sent.providerMessageId,
          leaseUntil: null,
          nextAttemptAt: null,
          lastError: null,
          updatedAt: done,
        })
        .where('id', '=', row.id)
        .execute()
    } catch (err) {
      // The mail went out; only the bookkeeping failed. The row stays `sending` until its lease
      // expires (then it is sent again: at-least-once). Not a delivery failure.
      deps.logger.error('email sent but its outbox row could not be updated', {
        outboxId: row.id,
        err,
      })
    }
    result.sent++
    run.okAt = done
    run.last = 'ok'
  }
  if (run.okAt !== null || run.errorAt !== null) await recordHealth(deps, run)
  return result
}

// ---------------------------------------------------------------- admin

export const OutboxQuery = z.object({
  // The web UI omits `status` for "all"; an empty value means the same.
  status: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['pending', 'sending', 'sent', 'failed']).optional(),
  ),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
})
export type OutboxQuery = z.infer<typeof OutboxQuery>

const nullableNumber = (v: number | null) => (v === null ? null : Number(v))

function toOutboxDto(r: OutboxRow & { ticketNumber: number | null }): OutboxDto {
  return {
    id: r.id,
    toEmail: r.toEmail,
    subject: r.subject,
    kind: r.kind as TemplateKind,
    ticketNumber: nullableNumber(r.ticketNumber),
    status: r.status as OutboxStatus,
    attempts: Number(r.attempts),
    lastError: r.lastError,
    nextAttemptAt: nullableNumber(r.nextAttemptAt),
    createdAt: Number(r.createdAt),
    sentAt: nullableNumber(r.sentAt),
  }
}

function outboxWithTicket(db: Db) {
  return db.selectFrom('emailOutbox as o').leftJoin('tickets as t', 't.id', 'o.ticketId')
}

async function findOutbox(db: Db, id: string): Promise<OutboxDto | null> {
  const r = await outboxWithTicket(db)
    .selectAll('o')
    .select('t.number as ticketNumber')
    .where('o.id', '=', id)
    .executeTakeFirst()
  return r ? toOutboxDto(r) : null
}

/** Newest first. */
export async function listOutbox(
  deps: Pick<AppDeps, 'db'>,
  q: OutboxQuery,
): Promise<{ items: OutboxDto[]; total: number }> {
  let base = outboxWithTicket(deps.db)
  if (q.status) base = base.where('o.status', '=', q.status)
  const [count, rows] = await Promise.all([
    base.select((eb) => eb.fn.countAll().as('n')).executeTakeFirst(),
    base
      .selectAll('o')
      .select('t.number as ticketNumber')
      .orderBy('o.createdAt', 'desc')
      .orderBy('o.id', 'desc')
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize)
      .execute(),
  ])
  return { items: rows.map(toOutboxDto), total: Number(count?.n ?? 0) }
}

/** A resent mail older than the link lifetime starts a new window (else delivery would expire it
 *  again at once); younger mail keeps its creation time. */
function restartedCreatedAt(now: number) {
  return sql<number>`case when created_at < cast(${now - LINK_TTL_MS} as bigint)
    then cast(${now} as bigint) else created_at end`
}

/**
 * Queues a `failed`, `sent` or `pending` mail again: pending, attempts 0, due now (the stored
 * message is sent as-is; mail older than 14 days restarts its expiry window). A row that is `sending` right now is left alone and returned unchanged
 * (no-op rather than 409: the admin sees its live state and can retry once it settles).
 * The audit entry is written in the same batch, only when the reset happened.
 */
export async function resendOutbox(deps: AppDeps, actorId: string, id: string): Promise<OutboxDto> {
  const { db } = deps
  const current = await findOutbox(db, id)
  if (!current) throw new AppError(404, 'OUTBOX_NOT_FOUND', 'Email record not found')
  if (current.status === 'sending') return current
  const now = deps.now()
  await atomic(db, deps.dialect, [
    db
      .updateTable('emailOutbox')
      .set({
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now,
        leaseUntil: null,
        sentAt: null,
        providerMessageId: null,
        createdAt: restartedCreatedAt(now),
        updatedAt: now,
      })
      .where('id', '=', id)
      .where('status', '!=', 'sending')
      .compile(),
    guardedAuditQuery(
      db,
      {
        actorId,
        action: 'email.outbox.resend',
        targetType: 'email_outbox',
        targetId: id,
        data: { previousStatus: current.status, attempts: current.attempts },
      },
      now,
      sql`exists (select 1 from email_outbox where id = cast(${id} as text)
        and status = 'pending' and updated_at = cast(${now} as bigint))`,
    ),
  ])
  return (await findOutbox(db, id)) as OutboxDto
}

/** Rows one "resend all failed" re-queues; the admin clicks again for more. */
export const RESEND_FAILED_LIMIT = 500

/**
 * Queues every `failed` mail again (oldest first, at most RESEND_FAILED_LIMIT per call), like
 * `resendOutbox`: pending, attempts 0, due now. One `atomic` batch of two statements: the update
 * (one statement that picks the rows itself, still guarded by status = 'failed') and an audit
 * entry whose count is the number of rows that update actually changed (SQLite `changes()`; a
 * data-modifying CTE on PostgreSQL), so a row re-queued or sent meanwhile is never counted.
 * No audit entry when nothing was re-queued. Returns that same count.
 */
export async function resendFailedOutbox(
  deps: AppDeps,
  actorId: string,
): Promise<{ count: number }> {
  const { db } = deps
  const now = deps.now()
  const auditId = uuidv7()
  const set = sql`status = 'pending', attempts = 0, next_attempt_at = cast(${now} as bigint),
    lease_until = null, sent_at = null, provider_message_id = null,
    created_at = ${restartedCreatedAt(now)}, updated_at = cast(${now} as bigint)`
  const where = sql`status = 'failed' and id in (select id from email_outbox
    where status = 'failed' order by created_at, id limit ${RESEND_FAILED_LIMIT})`
  const auditCols = sql`insert into audit_logs
    (id, actor_id, action, target_type, target_id, data_json, created_at)`
  const auditHead = sql`cast(${auditId} as text), cast(${actorId} as text),
    cast(${'email.outbox.resend_failed'} as text), cast(${'email_outbox'} as text),
    cast(${'failed'} as text)`
  const queries =
    deps.dialect === 'postgres'
      ? [
          sql`with changed as (update email_outbox set ${set} where ${where} returning 1)
            ${auditCols}
            select ${auditHead}, '{"count":' || cast(count(*) as text) || '}',
              cast(${now} as bigint)
            from changed having count(*) > 0`.compile(db),
        ]
      : [
          sql`update email_outbox set ${set} where ${where}`.compile(db),
          // changes(): rows changed by the update just before, on the same connection.
          sql`${auditCols}
            select ${auditHead}, '{"count":' || changes() || '}', cast(${now} as bigint)
            where changes() > 0`.compile(db),
        ]
  await atomic(db, deps.dialect, queries)
  const audit = await db
    .selectFrom('auditLogs')
    .select('dataJson')
    .where('id', '=', auditId)
    .executeTakeFirst()
  if (!audit?.dataJson) return { count: 0 }
  return { count: Number((JSON.parse(audit.dataJson) as { count: unknown }).count) }
}
