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

/**
 * The local wall clock at `ms`, written as if it were a UTC instant (whole seconds). Reads the
 * digit groups of `format()` (en-US numeric: month, day, year, hour, minute, second): about half
 * the cost of `formatToParts`, and independent of the separators ICU puts between them.
 */
function wallClock(ms: number, timeZone: string): number {
  const [mo, d, y, h, mi, sec] = (formatter(timeZone).format(ms).match(/\d+/g) ?? []).map(Number)
  return Date.UTC(y as number, (mo as number) - 1, d, h, mi, sec)
}

/** UTC offset of `timeZone` at `ms`, in ms (local = utc + offset), straight from Intl. */
function rawOffset(ms: number, timeZone: string): number {
  return wallClock(ms, timeZone) - (ms - (((ms % 1000) + 1000) % 1000))
}

/**
 * Offset probe spacing. Assumes no zone changes its offset twice within it, and that offsets
 * change on whole UTC minutes (both true of tzdata rules for any date this code sees).
 */
const PROBE = 7 * DAY

/**
 * One zone's UTC offsets over a growing range of instants, as segments between transitions.
 * Growing the range costs one Intl call per week, plus a binary search (about 14 calls) per
 * transition, so walking years of days stays cheap; lookups are a binary search over segments.
 */
class OffsetTable {
  /** Segment i has offset offs[i] from starts[i] up to starts[i + 1] (or `hi`). */
  private readonly starts: number[]
  private readonly offs: number[]
  private lo: number
  private hi: number

  constructor(
    private readonly timeZone: string,
    t: number,
  ) {
    this.starts = [t]
    this.offs = [rawOffset(t, timeZone)]
    this.lo = t
    this.hi = t
  }

  at(t: number): number {
    while (t > this.hi) this.grow(this.hi + PROBE)
    while (t < this.lo) this.grow(this.lo - PROBE)
    let i = 0
    let j = this.starts.length - 1
    while (i < j) {
      const m = (i + j + 1) >> 1
      if ((this.starts[m] as number) <= t) i = m
      else j = m - 1
    }
    return this.offs[i] as number
  }

  /** First minute in (a, b] whose offset is not `oa` (the offset at a; b's differs). */
  private transition(a: number, b: number, oa: number): number {
    let lo = Math.floor(a / MIN)
    let hi = Math.ceil(b / MIN)
    while (hi - lo > 1) {
      const m = Math.floor((lo + hi) / 2)
      if (rawOffset(m * MIN, this.timeZone) === oa) lo = m
      else hi = m
    }
    return hi * MIN
  }

  private grow(p: number): void {
    const o = rawOffset(p, this.timeZone)
    if (p > this.hi) {
      const last = this.offs[this.offs.length - 1] as number
      if (o !== last) {
        this.starts.push(this.transition(this.hi, p, last))
        this.offs.push(o)
      }
      this.hi = p
    } else {
      const first = this.offs[0] as number
      if (o !== first) {
        this.starts[0] = this.transition(p, this.lo, o)
        this.starts.unshift(p)
        this.offs.unshift(o)
      } else {
        this.starts[0] = p
      }
      this.lo = p
    }
  }
}

const tables = new Map<string, OffsetTable>()

/** UTC offset of `timeZone` at `ms`, in ms (local = utc + offset). */
function offsetAt(ms: number, timeZone: string): number {
  let t = tables.get(timeZone)
  if (!t) {
    t = new OffsetTable(timeZone, ms)
    tables.set(timeZone, t)
  }
  return t.at(ms)
}

/**
 * Local wall time (as a UTC-like number) to the UTC instant. The offsets a day either side bracket
 * any nearby transition: if the local time is consistent with the earlier one, it is that instant
 * (so a repeated fall-back time resolves to its first occurrence); else with the later one. A time
 * skipped by a jump matches neither and resolves with the pre-jump offset, i.e. just past the
 * jump (NY 02:30 -> 03:30 EDT, Berlin 02:30 -> 03:30 CEST). Works the same east and west of UTC.
 */
export function localToUtc(local: number, timeZone: string): number {
  const early = offsetAt(local - DAY, timeZone)
  if (offsetAt(local - early, timeZone) === early) return local - early
  const late = offsetAt(local + DAY, timeZone)
  if (offsetAt(local - late, timeZone) === late) return local - late
  return local - early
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

/** The local calendar day of `ms` in `timeZone`, as a day number (days since 1970-01-01). */
export const localDayOf = (ms: number, timeZone: string) =>
  Math.floor((ms + offsetAt(ms, timeZone)) / DAY)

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
  closedAt: number | null
}

/**
 * Whether a deadline of a stopped ticket was missed: its event came late or, without the event,
 * the deadline lapsed before the clock stopped at `stopped`. Same rule as the statistics
 * (`lapsed` in stats.ts), so badge and SLA percentages agree.
 */
const missed = (doneAt: number | null, due: number | null, stopped: number) =>
  due !== null && (doneAt !== null ? doneAt > due : due < stopped)

export function slaState(t: SlaTicket, now: number): SlaState {
  if (t.firstResponseDueAt === null && t.resolveDueAt === null) return 'none'
  if (t.status === 'waiting_user') return 'paused'
  if (t.status === 'resolved' || t.status === 'closed') {
    // Neither met nor missed (stopped before the due without the event) shows as met.
    const stopped = Math.min(t.resolvedAt ?? now, t.closedAt ?? now, now)
    const resolutionStopped = Math.min(t.slaPausedAt ?? now, stopped)
    return missed(t.firstResponseAt, t.firstResponseDueAt, stopped) ||
      missed(t.resolvedAt, t.resolveDueAt, resolutionStopped)
      ? 'breached'
      : 'met'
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
  /** Told when a deadline is too far out to compute and is stored as NULL (no SLA). */
  onOverflow?: (info: { timezone: string | null; targetMinutes: number }) => void
}

export function hoursOf(settings: SlaSettings, timezone: string): Hours {
  return settings.businessHours.mode === '24x7'
    ? { mode: '24x7' }
    : { mode: 'custom', week: settings.businessHours.week, timezone }
}

/** Deadline, or null when it lies too far out to compute (sparse hours with a huge target). */
function dueOrNull(created: number, target: number, paused: number, ctx: SlaContext) {
  try {
    return computeDue(created, target, paused, ctx.hours)
  } catch (e) {
    if (!(e instanceof RangeError)) throw e
    ctx.onOverflow?.({
      timezone: ctx.hours.mode === 'custom' ? ctx.hours.timezone : null,
      targetMinutes: target + paused,
    })
    return null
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
    firstResponseDueAt: dueOrNull(createdAt, target.firstResponseMinutes, 0, ctx),
    resolveDueAt: dueOrNull(createdAt, target.resolveMinutes, 0, ctx),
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
 * - entering waiting_user starts a pause; leaving it credits the paused business minutes,
 *   recomputes the resolve deadline from creation and re-arms the SLA warning;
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
      set.resolveDueAt = dueOrNull(created, target.resolveMinutes, paused, ctx)
      // A new deadline may warn again (ruling T7-0).
      set.slaWarnedAt = null
    }
    if (priorityChanged) {
      if (row.firstResponseDueAt !== null && row.firstResponseAt === null) {
        set.firstResponseDueAt = dueOrNull(created, target.firstResponseMinutes, 0, ctx)
      }
      set.slaWarnedAt = null
    }
  }
  return set
}
