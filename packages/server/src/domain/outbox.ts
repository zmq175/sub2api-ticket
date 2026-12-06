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
import { isSafeAddress, MailError, type MailMessage } from '../mail/message'
import {
  getTemplate,
  isLocale,
  isTemplateKind,
  markdownListItem,
  renderTemplate,
  replyExcerpt,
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
  getDecryptedEmailConfig,
  getNotificationSettings,
  type ResolvedEmailConfig,
} from './email-settings'
import type { NotificationPayload } from './notify'

const MINUTE = 60_000

/**
 * Retries after the first failed send (contracts: "失败最多重试 6 次"): a mail is sent at most
 * 1 + MAX_ATTEMPTS times and is `failed` after its 7th failure (`attempts` counts failures).
 */
export const MAX_ATTEMPTS = 6
/** Wait after the n-th failure: min(2^n, 360) minutes → 2, 4, 8, 16, 32, 64. */
const MAX_BACKOFF_MINUTES = 360
/** A claimed (`sending`) row goes back to `pending` if its run dies; one send is ≤ 45 s. */
const LEASE_MS = 10 * MINUTE
/** Sending is switched off: the claimed row waits this long before it is looked at again. */
const PAUSE_MS = 15 * MINUTE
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
  },
  en: {
    ticket_created: 'opened the ticket',
    user_replied: 'replied',
    agent_replied: 'replied',
    info_requested: 'asked for more information',
    ticket_resolved: 'marked the ticket as resolved',
    ticket_assigned: 'assigned the ticket to you',
  },
}
const QUOTE_SEP: Record<Locale, string> = { zh: '：', en: ': ' }
/** Shown instead of an empty excerpt (a reply with attachments only). */
const NO_TEXT: Record<Locale, string> = { zh: '（仅包含附件）', en: '(attachments only)' }

/** Kinds that go to staff; their links open the agent view. */
const STAFF_KINDS = new Set<string>(['ticket_created', 'user_replied', 'ticket_assigned'])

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
  afterRead?: () => Promise<void>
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
    case 'ticket_created':
    case 'user_replied':
      // Mirrors planNotifications: the assignee hears via userReply, unassigned staff via newTicket.
      return ticket.assigneeId === recipientId ? 'userReply' : 'newTicket'
    default:
      return null
  }
}

/** An absolute http(s) URL `renderTemplate` accepts as `link`, or the fallback. */
function safeLink(url: string, fallback: string): string {
  const u = url.replace(/\(/g, '%28').replace(/\)/g, '%29')
  return /^https?:\/\/[^\s()<>]+$/i.test(u) ? u : fallback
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
  notif: Awaited<ReturnType<typeof getNotificationSettings>>,
  recipient: Pick<Selectable<UsersTable>, 'id' | 'username' | 'locale'>,
  ticket: TicketInfo,
  events: EventRow[],
  now: number,
): Promise<RenderedMail> {
  const first = events[0] as EventRow
  const single = events.length === 1 && isTemplateKind(first.kind) ? first.kind : null
  const kind: TemplateKind = single ?? 'digest'
  const locale: Locale =
    recipient.locale && isLocale(recipient.locale) ? recipient.locale : notif.defaultLocale
  const publicUrl = deps.env.PUBLIC_URL.replace(/\/+$/, '')
  const host = new URL(deps.env.PUBLIC_URL).hostname
  const secret = deps.env.APP_SECRET

  let link: string
  if (notif.linksEnabled) {
    const k = await signTicketLink(secret, {
      ticketId: ticket.id,
      userId: recipient.id,
      exp: now + LINK_TTL_MS,
    })
    const staff = events.some((e) => STAFF_KINDS.has(e.kind))
    link = `${publicUrl}${staff ? '/agent' : ''}/t/${ticket.number}?k=${k}`
  } else {
    link = safeLink(notif.openInSiteUrl, publicUrl)
  }

  const last = payloadOf(events.at(-1) as EventRow)
  const status = (last?.toStatus ?? ticket.status) as TicketStatus
  const firstPayload = payloadOf(first)
  const updates = events
    .map((e) => {
      const p = payloadOf(e)
      const desc =
        isTemplateKind(e.kind) && e.kind in DESCRIBE[locale]
          ? DESCRIBE[locale][e.kind as NotificationKind]
          : e.kind
      // Excerpts are user text: only ever passed through markdownListItem (flattened + escaped).
      const ex = p?.excerpt ? replyExcerpt(p.excerpt, DIGEST_EXCERPT_CHARS) : ''
      const parts = [p?.actorName ?? '', ex ? `${desc}${QUOTE_SEP[locale]}${ex}` : desc]
      return markdownListItem(parts.filter((s) => s !== ''))
    })
    .join('\n')
  const all: Record<string, string> = {
    'site.name': notif.siteName,
    'ticket.no': formatTicketNo(ticket.number),
    'ticket.subject': ticket.subject,
    'ticket.status': STATUS_LABEL[locale][status] ?? status,
    link,
    'recipient.name': recipient.username,
    // `excerpt` may be "" (attachments only) or null: both show the placeholder.
    'reply.excerpt': firstPayload?.excerpt ? firstPayload.excerpt : NO_TEXT[locale],
    'reply.author': firstPayload?.actorName ?? '',
    'actor.name': firstPayload?.actorName ?? '',
    updates,
  }
  // Only the names this kind's template may use (templates.ts allow-list).
  const vars = Object.fromEntries(templateVariables(kind).map((v) => [v, all[v] ?? '']))
  const tpl = await getTemplate(deps.db, kind, locale)
  const rendered = renderTemplate(tpl, vars, { kind, locale })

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

/**
 * Turns due notification events into outbox mails: one mail per (recipient, ticket) group whose
 * oldest unclaimed event is at least `coalesceSeconds` old. A single event uses its own template,
 * several use `digest`. A recipient who is disabled or has no usable address gets no mail; the
 * events are still claimed (outbox_id = SKIPPED_OUTBOX_ID) and counted as skipped, as is a group
 * that a concurrent run claimed first.
 */
export async function coalesceNotifications(
  deps: AppDeps,
  opts: { limitGroups?: number } = {},
  hooks: CoalesceHooks = {},
): Promise<{ created: number; skipped: number }> {
  const { db } = deps
  const now = deps.now()
  const notif = await getNotificationSettings(deps)
  const cutoff = now - notif.coalesceSeconds * 1000
  const groups = await db
    .selectFrom('notificationEvents')
    .select((eb) => ['recipientId', 'ticketId', eb.fn.min('createdAt').as('firstAt')])
    .where('outboxId', 'is', null)
    .groupBy(['recipientId', 'ticketId'])
    .having((eb) => eb(eb.fn.min('createdAt'), '<=', cutoff))
    .orderBy('firstAt')
    .orderBy('recipientId')
    .orderBy('ticketId')
    .limit(opts.limitGroups ?? 50)
    .execute()

  let created = 0
  let skipped = 0
  for (const g of groups) {
    try {
      const r = await coalesceGroup(deps, notif, g, now, hooks)
      if (r === 'created') created++
      else skipped++
    } catch (err) {
      // One broken group must not block the others; it is retried on the next run.
      deps.logger.error('coalesce group failed', {
        recipientId: g.recipientId,
        ticketId: g.ticketId,
        err,
      })
    }
  }
  return { created, skipped }
}

async function coalesceGroup(
  deps: AppDeps,
  notif: Awaited<ReturnType<typeof getNotificationSettings>>,
  g: { recipientId: string; ticketId: string },
  now: number,
  hooks: CoalesceHooks,
): Promise<'created' | 'skipped'> {
  const { db } = deps
  const events = await db
    .selectFrom('notificationEvents')
    .selectAll()
    .where('recipientId', '=', g.recipientId)
    .where('ticketId', '=', g.ticketId)
    .where('outboxId', 'is', null)
    .orderBy('createdAt')
    .orderBy('id')
    .limit(MAX_EVENTS_PER_MAIL)
    .execute()
  if (events.length === 0) return 'skipped'
  const ids = events.map((e) => e.id)
  const [recipient, ticket] = await Promise.all([
    db
      .selectFrom('users')
      .select(['id', 'email', 'username', 'status', 'locale'])
      .where('id', '=', g.recipientId)
      .executeTakeFirst(),
    db
      .selectFrom('tickets')
      .select(['id', 'number', 'subject', 'status', 'assigneeId'])
      .where('id', '=', g.ticketId)
      .executeTakeFirst(),
  ])

  const reachable = recipient?.status === 'active' && usableAddress(recipient.email)
  if (!recipient || !reachable || !ticket) {
    await hooks.afterRead?.()
    await atomic(deps.db, deps.dialect, claimQueries(db, ids, SKIPPED_OUTBOX_ID))
    return 'skipped'
  }

  const t: TicketInfo = { ...ticket, number: Number(ticket.number) }
  const mail = await renderMail(deps, notif, recipient, t, events, now)
  const outboxId = uuidv7()
  await hooks.afterRead?.()
  await atomic(
    deps.db,
    deps.dialect,
    createOutboxBatch(db, ids, {
      id: outboxId,
      ticketId: t.id,
      recipientId: recipient.id,
      toEmail: recipient.email,
      mail,
      now,
    }),
  )
  const row = await db
    .selectFrom('emailOutbox')
    .select('id')
    .where('id', '=', outboxId)
    .executeTakeFirst()
  return row ? 'created' : 'skipped'
}

// ---------------------------------------------------------------- health

export interface EmailHealth {
  lastOkAt: number | null
  lastErrorAt: number | null
}

const HEALTH_KEY = 'email_health'
/** Last known value per database (one per process on Node, per isolate on Workers). */
const healthCache = new WeakMap<Db, EmailHealth>()

function parseHealth(json: string | undefined): EmailHealth {
  const out: EmailHealth = { lastOkAt: null, lastErrorAt: null }
  if (!json) return out
  try {
    const v = JSON.parse(json) as Record<string, unknown>
    if (typeof v.lastOkAt === 'number') out.lastOkAt = v.lastOkAt
    if (typeof v.lastErrorAt === 'number') out.lastErrorAt = v.lastErrorAt
  } catch {
    // unreadable: treated as no history
  }
  return out
}

async function recordHealth(
  deps: AppDeps,
  run: { okAt: number | null; errorAt: number | null; last: 'ok' | 'error' },
): Promise<void> {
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
  }
  // The run's final outcome wins a same-millisecond tie.
  if (run.last === 'ok' && next.lastOkAt !== null && next.lastErrorAt !== null) {
    if (next.lastOkAt <= next.lastErrorAt) next.lastOkAt = next.lastErrorAt + 1
  }
  if (run.last === 'error' && next.lastOkAt !== null && next.lastErrorAt !== null) {
    if (next.lastErrorAt <= next.lastOkAt) next.lastErrorAt = next.lastOkAt + 1
  }
  healthCache.set(deps.db, next)
  if (next.lastOkAt === prev.lastOkAt && next.lastErrorAt === prev.lastErrorAt) return
  const valueJson = JSON.stringify(next)
  const now = deps.now()
  await deps.db
    .insertInto('settings')
    .values({ key: HEALTH_KEY, valueJson, updatedAt: now })
    .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt: now }))
    .execute()
}

/**
 * `/healthz` email field: `disabled` unless sending is on with a method chosen; `failing` when the
 * latest delivery attempt failed and none succeeded since; otherwise `ok`. One settings read
 * (shared by every process, so it is right on Workers whichever isolate delivered).
 */
export async function emailHealthState(
  deps: Pick<AppDeps, 'db'>,
): Promise<'disabled' | 'ok' | 'failing'> {
  const rows = await deps.db
    .selectFrom('settings')
    .select(['key', 'valueJson'])
    .where('key', 'in', ['email', HEALTH_KEY])
    .execute()
  const get = (k: string) => rows.find((r) => r.key === k)?.valueJson
  let enabled = false
  try {
    const s = JSON.parse(get('email') ?? '{}') as { enabled?: unknown; provider?: unknown }
    enabled = s.enabled === true && typeof s.provider === 'string' && s.provider !== ''
  } catch {
    enabled = false
  }
  if (!enabled) return 'disabled'
  const h = parseHealth(get(HEALTH_KEY))
  if (h.lastErrorAt !== null && (h.lastOkAt === null || h.lastErrorAt > h.lastOkAt)) {
    return 'failing'
  }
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
  out = out.replace(/[^\x20-\x7e -￿]+/g, ' ').trim()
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

/**
 * Sends due `pending` rows, oldest first. Each row is claimed (`sending` + 10-minute lease) just
 * before its send, so concurrent runs never send the same row twice; leases of crashed runs are
 * released first. Sending switched off → the claimed row is pushed back 15 minutes and the run
 * stops (nothing is lost). A transport this runtime cannot build fails each claimed row
 * permanently. Transient failures back off min(2^attempts, 360) minutes (2…64); permanent ones,
 * or the failure after the 6th retry, end in `failed`.
 */
export async function deliverOutbox(
  deps: AppDeps,
  opts: { limit?: number } = {},
): Promise<{ sent: number; retried: number; failed: number }> {
  const { db } = deps
  const result = { sent: 0, retried: 0, failed: 0 }
  const start = deps.now()
  await db
    .updateTable('emailOutbox')
    .set({ status: 'pending', leaseUntil: null, updatedAt: start })
    .where('status', '=', 'sending')
    .where('leaseUntil', '<', start)
    .execute()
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

  const host = new URL(deps.env.PUBLIC_URL).hostname
  let cfg: ResolvedEmailConfig | null = null
  let transport: MailTransport | null = null
  let transportError: MailError | null = null
  const run: { okAt: number | null; errorAt: number | null; last: 'ok' | 'error' } = {
    okAt: null,
    errorAt: null,
    last: 'ok',
  }

  for (const row of due) {
    const now = deps.now()
    const claim = await db
      .updateTable('emailOutbox')
      .set({ status: 'sending', leaseUntil: now + LEASE_MS, updatedAt: now })
      .where('id', '=', row.id)
      .where('status', '=', 'pending')
      .executeTakeFirst()
    if (Number(claim.numUpdatedRows) === 0) continue

    if (!transport && !transportError) {
      cfg = await getDecryptedEmailConfig(deps)
      if (!cfg) {
        await db
          .updateTable('emailOutbox')
          .set({
            status: 'pending',
            leaseUntil: null,
            nextAttemptAt: now + PAUSE_MS,
            updatedAt: now,
          })
          .where('id', '=', row.id)
          .execute()
        deps.logger.info('email delivery paused: sending is off or not configured')
        break
      }
      try {
        transport = createTransport(deps, cfg)
      } catch (e) {
        transportError = e instanceof MailError ? e : new MailError(errorText(e), true)
      }
    }

    try {
      if (transportError) throw transportError
      const sent = await (transport as MailTransport).send(
        toMessage(row, cfg as ResolvedEmailConfig, host),
      )
      const done = deps.now()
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
      result.sent++
      run.okAt = done
      run.last = 'ok'
    } catch (e) {
      const done = deps.now()
      const attempts = Number(row.attempts) + 1
      const permanent = e instanceof MailError && e.permanent
      const lastError = cleanError(
        e instanceof MailError ? e.message : `unexpected error: ${errorText(e)}`,
        cfg,
      )
      const giveUp = permanent || attempts > MAX_ATTEMPTS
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
      run.errorAt = done
      run.last = 'error'
      deps.logger.warn('email delivery failed', {
        outboxId: row.id,
        attempts,
        permanent,
        error: lastError,
      })
    }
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
  page: z.coerce.number().int().min(1).default(1),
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

/**
 * Queues a `failed`, `sent` or `pending` mail again: pending, attempts 0, due now (the stored
 * message is sent as-is). A row that is `sending` right now is left alone and returned unchanged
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
