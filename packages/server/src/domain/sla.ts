import {
  type BusinessDay,
  type Priority,
  SLA_RISK_WINDOW_MS,
  type SlaSettings,
  type SlaState,
  type TicketStatus,
} from '@sub2api-ticket/shared'

/**
 * Business-time arithmetic, deadlines and SLA state. Pure (no I/O); runs on Node and Workers.
 * Custom hours are wall-clock windows in an IANA zone; DST is handled by resolving each window's
 * local start and end to UTC on its own day.
 */

export type Hours = { mode: '24x7' } | { mode: 'custom'; week: BusinessDay[]; timezone: string }

const MIN = 60_000
const DAY = 86_400_000
/** Upper bound on days walked by `addBusinessMinutes` (about ten years). */
const MAX_DAYS = 3700

const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    formatters.set(timeZone, f)
  }
  return f
}

/** The local wall clock at `ms`, written as if it were a UTC instant (whole seconds). */
function wallClock(ms: number, timeZone: string): number {
  const p: Record<string, number> = {}
  for (const part of formatter(timeZone).formatToParts(ms)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value)
  }
  return Date.UTC(
    p.year as number,
    (p.month as number) - 1,
    p.day as number,
    p.hour as number,
    p.minute as number,
    p.second as number,
  )
}

/** UTC offset of `timeZone` at `ms`, in ms (local = utc + offset). */
function offsetAt(ms: number, timeZone: string): number {
  return wallClock(ms, timeZone) - (ms - (((ms % 1000) + 1000) % 1000))
}

/** Local wall time (as a UTC-like number) to the UTC instant: guess with that offset, correct once. */
function localToUtc(local: number, timeZone: string): number {
  const guess = local - offsetAt(local, timeZone)
  return local - offsetAt(guess, timeZone)
}

const hhmmToMinutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5))

/** Monday-based weekday (0 = Monday) of a day number (days since 1970-01-01, a Thursday). */
const weekdayOf = (dayNum: number) => (((dayNum + 3) % 7) + 7) % 7

/** The business window of local day `dayNum` as UTC [start, end), or null when closed. */
function windowOf(
  dayNum: number,
  hours: Extract<Hours, { mode: 'custom' }>,
): [number, number] | null {
  const d = hours.week[weekdayOf(dayNum)]
  if (!d) return null
  const midnight = dayNum * DAY
  return [
    localToUtc(midnight + hhmmToMinutes(d.start) * MIN, hours.timezone),
    localToUtc(midnight + hhmmToMinutes(d.end) * MIN, hours.timezone),
  ]
}

const localDayOf = (ms: number, timeZone: string) => Math.floor(wallClock(ms, timeZone) / DAY)

/** The instant `minutes` business minutes after `start`. 0 minutes is `start` itself. */
export function addBusinessMinutes(start: number, minutes: number, hours: Hours): number {
  if (hours.mode === '24x7' || minutes <= 0) return start + Math.max(0, minutes) * MIN
  let remaining = minutes * MIN
  const first = localDayOf(start, hours.timezone)
  for (let day = first; day <= first + MAX_DAYS; day++) {
    const w = windowOf(day, hours)
    if (!w) continue
    const from = Math.max(start, w[0])
    if (from >= w[1]) continue
    const available = w[1] - from
    if (remaining <= available) return from + remaining
    remaining -= available
  }
  throw new RangeError(`business time does not fit in ${MAX_DAYS} days`)
}

/** Business minutes in [a, b) (rounded to whole minutes); 0 when a >= b. */
export function businessMinutesBetween(a: number, b: number, hours: Hours): number {
  if (a >= b) return 0
  if (hours.mode === '24x7') return Math.round((b - a) / MIN)
  let total = 0
  const last = localDayOf(b, hours.timezone)
  for (let day = localDayOf(a, hours.timezone); day <= last; day++) {
    const w = windowOf(day, hours)
    if (!w) continue
    const overlap = Math.min(b, w[1]) - Math.max(a, w[0])
    if (overlap > 0) total += overlap
  }
  return Math.round(total / MIN)
}

/** Deadline `targetMinutes` business minutes after creation, pushed out by paused business time. */
export function computeDue(
  createdAt: number,
  targetMinutes: number,
  pausedMinutes: number,
  hours: Hours,
): number {
  return addBusinessMinutes(createdAt, targetMinutes + pausedMinutes, hours)
}

export interface SlaTicket {
  status: TicketStatus
  firstResponseAt: number | null
  firstResponseDueAt: number | null
  resolvedAt: number | null
  resolveDueAt: number | null
  slaPausedAt: number | null
}

const onTime = (doneAt: number | null, due: number | null) =>
  due === null || (doneAt !== null && doneAt <= due)

export function slaState(t: SlaTicket, now: number): SlaState {
  if (t.firstResponseDueAt === null && t.resolveDueAt === null) return 'none'
  if (t.status === 'waiting_user') return 'paused'
  if (t.status === 'resolved' || t.status === 'closed') {
    return onTime(t.firstResponseAt, t.firstResponseDueAt) && onTime(t.resolvedAt, t.resolveDueAt)
      ? 'met'
      : 'breached'
  }
  const open = [t.firstResponseAt === null ? t.firstResponseDueAt : null, t.resolveDueAt].filter(
    (d): d is number => d !== null,
  )
  if (open.length === 0) return 'ok'
  const earliest = Math.min(...open)
  if (earliest < now) return 'breached'
  return earliest - now <= SLA_RISK_WINDOW_MS ? 'at_risk' : 'ok'
}

// ---------------------------------------------------------------------------------------------
// Ticket write path
// ---------------------------------------------------------------------------------------------

/** What deadline maths needs: the targets, and the business hours in the site's time zone. */
export interface SlaContext {
  settings: SlaSettings
  hours: Hours
}

export function hoursOf(settings: SlaSettings, timezone: string): Hours {
  return settings.businessHours.mode === '24x7'
    ? { mode: '24x7' }
    : { mode: 'custom', week: settings.businessHours.week, timezone }
}

/** Deadline, or null when it lies too far out to compute (sparse hours with a huge target). */
function dueOrNull(created: number, target: number, paused: number, hours: Hours): number | null {
  try {
    return computeDue(created, target, paused, hours)
  } catch (e) {
    if (e instanceof RangeError) return null
    throw e
  }
}

export interface SlaColumns {
  firstResponseDueAt?: number | null
  resolveDueAt?: number | null
  slaPausedAt?: number | null
  slaPausedMinutes?: number
  slaWarnedAt?: number | null
}

/** Deadlines of a new ticket; null (no SLA) while SLA is turned off. */
export function slaOnCreate(
  createdAt: number,
  priority: Priority,
  ctx: SlaContext,
): { firstResponseDueAt: number | null; resolveDueAt: number | null } {
  if (!ctx.settings.enabled) return { firstResponseDueAt: null, resolveDueAt: null }
  const target = ctx.settings.targets[priority]
  return {
    firstResponseDueAt: dueOrNull(createdAt, target.firstResponseMinutes, 0, ctx.hours),
    resolveDueAt: dueOrNull(createdAt, target.resolveMinutes, 0, ctx.hours),
  }
}

/** The SLA-relevant part of a stored ticket row (PG bigints may arrive as strings). */
export interface SlaRow {
  status: string
  priority: string
  createdAt: number | string
  firstResponseAt: number | string | null
  firstResponseDueAt: number | string | null
  resolveDueAt: number | string | null
  slaPausedAt: number | string | null
  slaPausedMinutes: number | string
}

export interface SlaChange {
  next: TicketStatus
  priority: Priority
  now: number
}

const hasSla = (row: SlaRow) => row.firstResponseDueAt !== null || row.resolveDueAt !== null

/** Does `slaQueries` need settings for this change? (Lets callers skip the settings read.) */
export function slaNeedsContext(row: SlaRow, c: Pick<SlaChange, 'next' | 'priority'>): boolean {
  if (!hasSla(row)) return false
  const leavesWaiting = row.status === 'waiting_user' && c.next !== row.status
  return leavesWaiting || c.priority !== row.priority
}

/**
 * Column assignments that keep a ticket's SLA bookkeeping right through one change, for the same
 * UPDATE as the change itself. Tickets without deadlines (pre-P4, or created with SLA off) get none.
 * - entering waiting_user starts a pause; leaving it credits the paused business minutes and
 *   recomputes the resolve deadline from creation;
 * - a priority change recomputes both deadlines from creation with the new targets (a first
 *   response already given keeps its deadline) and re-arms the SLA warning.
 * `ctx` is required whenever `slaNeedsContext` says so.
 */
export function slaQueries(row: SlaRow, c: SlaChange, ctx: SlaContext | null): SlaColumns {
  const set: SlaColumns = {}
  if (!hasSla(row)) return set
  if (slaNeedsContext(row, c) && !ctx) throw new Error('slaQueries: SLA context required')
  const statusChanged = c.next !== row.status
  let paused = Number(row.slaPausedMinutes)
  let recompute = false
  if (statusChanged && c.next === 'waiting_user') set.slaPausedAt = c.now
  if (statusChanged && row.status === 'waiting_user' && ctx) {
    if (row.slaPausedAt !== null) {
      paused += businessMinutesBetween(Number(row.slaPausedAt), c.now, ctx.hours)
    }
    set.slaPausedAt = null
    set.slaPausedMinutes = paused
    recompute = true
  }
  const priorityChanged = c.priority !== row.priority
  if ((recompute || priorityChanged) && ctx) {
    const target = ctx.settings.targets[c.priority]
    const created = Number(row.createdAt)
    if (row.resolveDueAt !== null) {
      set.resolveDueAt = dueOrNull(created, target.resolveMinutes, paused, ctx.hours)
    }
    if (priorityChanged) {
      if (row.firstResponseDueAt !== null && row.firstResponseAt === null) {
        set.firstResponseDueAt = dueOrNull(created, target.firstResponseMinutes, 0, ctx.hours)
      }
      set.slaWarnedAt = null
    }
  }
  return set
}
