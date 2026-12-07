import type { DurationStats, StatsDto } from '@sub2api-ticket/shared'
import { sql } from 'kysely'
import { chunks } from '../db/chunks'
import type { AppDeps } from '../deps'
import { toCsv } from './csv'
import { getGeneralSettings } from './general-settings'
import { localDayOf, localToUtc } from './sla'

/** Most tickets one statistics request reads; past it the response says `truncated: true`. */
export const STATS_MAX_TICKETS = 20_000

const MIN = 60_000
const DAY = 86_400_000
const ACTIVE = ['open', 'in_progress', 'waiting_user'] as const

type Days = StatsDto['days']
type Deps = Pick<AppDeps, 'db' | 'env' | 'now'>

const num = (v: number | string | null): number | null => (v === null ? null : Number(v))

/** Nearest-rank percentile: the ceil(pct/100 · n)-th smallest value. Null for no values. */
export function percentile(values: number[], pct: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.max(1, Math.ceil((pct * sorted.length) / 100))
  return sorted[rank - 1] as number
}

function durations(minutes: number[]): DurationStats {
  return {
    medianMin: percentile(minutes, 50),
    p90Min: percentile(minutes, 90),
    count: minutes.length,
  }
}

/** Share of `met` in `total` as a percentage with one decimal; null when nothing qualifies. */
const pct = (met: number, total: number) =>
  total === 0 ? null : Math.round((met * 1000) / total) / 10

/**
 * The window: the last `days` local calendar days in `timeZone`, today included. `firstDay` is a
 * day number (days since 1970-01-01), `from` the UTC instant of its local midnight.
 */
export function statsWindow(
  now: number,
  days: number,
  timeZone: string,
): { firstDay: number; from: number } {
  const firstDay = localDayOf(now, timeZone) - days + 1
  return { firstDay, from: localToUtc(firstDay * DAY, timeZone) }
}

/** Natural (wall-clock) minutes from a to b, whole minutes. */
const minutesBetween = (a: number, b: number) => Math.round((b - a) / MIN)

/**
 * Statistics over the last `days` local calendar days in `general.timezone`, today included.
 * Everything counts what happened inside the window:
 * - `daily`: tickets created / resolved per local day;
 * - `firstResponse` / `resolution`: natural minutes from creation, for first responses and
 *   resolutions given in the window (median and P90, nearest rank);
 * - `sla`: of the deadlines settled in the window, the share met. A deadline is settled when its
 *   event happened in the window (met if at or before the deadline), or when it lapsed in the
 *   window without the event while the ticket was still running: missed if
 *   `from <= due < end`, where `end` is when the clock stopped — resolved or closed (and, for
 *   resolution, paused waiting for the user) — else now. A later status change cannot erase
 *   such a miss.
 *   Tickets without a deadline do not count;
 * - `satisfaction`: ratings given in the window;
 * - `agents`: active team members (plus anyone else assigned something in the data), with their
 *   currently open assigned tickets (all time), resolutions in the window and the median first
 *   response of their tickets in the window (by current assignee).
 * Reads only the needed columns of tickets active in the window (`last_activity_at`, which every
 * creation, reply, status change and rating moves), newest first, at most `maxTickets`. Running
 * tickets untouched since before the window can still miss a deadline inside it: one aggregate
 * over the active statuses (disjoint from the main read: `last_activity_at < from`) counts those
 * misses with the same rule. Five queries (one more to name assignees who are no longer team
 * members).
 */
export async function computeStats(
  deps: Deps,
  days: Days,
  opts: { maxTickets?: number } = {},
): Promise<StatsDto> {
  const max = opts.maxTickets ?? STATS_MAX_TICKETS
  const now = deps.now()
  const { timezone } = await getGeneralSettings(deps)
  const { firstDay, from } = statsWindow(now, days, timezone)
  const { db } = deps

  const [read, openRows, team, untouched] = await Promise.all([
    db
      .selectFrom('tickets')
      .select([
        'status',
        'assigneeId',
        'createdAt',
        'firstResponseAt',
        'firstResponseDueAt',
        'resolvedAt',
        'resolveDueAt',
        'slaPausedAt',
        'closedAt',
        'rating',
        'ratedAt',
      ])
      .where('lastActivityAt', '>=', from)
      .orderBy('lastActivityAt', 'desc')
      .orderBy('id', 'desc')
      .limit(max + 1)
      .execute(),
    db
      .selectFrom('tickets')
      .select(['assigneeId', sql<number | string>`count(*)`.as('n')])
      .where('status', 'in', ACTIVE)
      .where('assigneeId', 'is not', null)
      .groupBy('assigneeId')
      .execute(),
    db
      .selectFrom('teamMembers as t')
      .innerJoin('users as u', 'u.id', 't.userId')
      .select(['u.id as id', 'u.username as name'])
      .where('t.active', '=', 1)
      .execute(),
    // Misses of running tickets the main read does not see (same rule as `lapsed` below; such
    // tickets are neither closed nor answered/resolved, active statuses only).
    db
      .selectFrom('tickets')
      .select([
        sql<number | string | null>`sum(case when first_response_at is null
          and first_response_due_at >= ${from} and first_response_due_at < ${now}
          then 1 else 0 end)`.as('fr'),
        sql<number | string | null>`sum(case when resolve_due_at >= ${from}
          and resolve_due_at < coalesce(sla_paused_at, ${now}) then 1 else 0 end)`.as('res'),
      ])
      .where('status', 'in', ACTIVE)
      .where('lastActivityAt', '<', from)
      .executeTakeFirst(),
  ])
  const truncated = read.length > max
  const rows = truncated ? read.slice(0, max) : read

  const inWindow = (t: number | null): t is number => t !== null && t >= from
  /** A deadline that lapsed inside the window before the ticket's clock stopped at `end`. */
  const lapsed = (due: number, end: number) => due >= from && due < end
  const daily = Array.from({ length: days }, (_, i) => ({
    date: new Date((firstDay + i) * DAY).toISOString().slice(0, 10),
    created: 0,
    resolved: 0,
  }))
  const bucket = (t: number) => daily[localDayOf(t, timezone) - firstDay]

  const frMinutes: number[] = []
  const resMinutes: number[] = []
  const sla = { frMet: 0, frTotal: 0, resMet: 0, resTotal: 0 }
  const ratings: number[] = []
  const perAgent = new Map<string, { resolved: number; fr: number[] }>()
  const agentStats = (id: string) => {
    let a = perAgent.get(id)
    if (!a) {
      a = { resolved: 0, fr: [] }
      perAgent.set(id, a)
    }
    return a
  }

  for (const r of rows) {
    const created = Number(r.createdAt)
    const fr = num(r.firstResponseAt)
    const frDue = num(r.firstResponseDueAt)
    const resolved = num(r.resolvedAt)
    const resDue = num(r.resolveDueAt)
    const ratedAt = num(r.ratedAt)
    // When the ticket stopped running (resolved or closed); for resolution `resolved` is null here.
    const stopped = Math.min(resolved ?? now, num(r.closedAt) ?? now, now)

    if (inWindow(created)) {
      const b = bucket(created)
      if (b) b.created++
    }
    if (inWindow(fr)) {
      const m = minutesBetween(created, fr)
      frMinutes.push(m)
      if (r.assigneeId) agentStats(r.assigneeId).fr.push(m)
    }
    if (inWindow(resolved)) {
      const b = bucket(resolved)
      if (b) b.resolved++
      resMinutes.push(minutesBetween(created, resolved))
      if (r.assigneeId) agentStats(r.assigneeId).resolved++
    }
    // The column only ever holds 1–5 (validated on write).
    if (inWindow(ratedAt) && r.rating !== null) ratings.push(Number(r.rating))

    if (frDue !== null) {
      if (fr !== null) {
        if (inWindow(fr)) {
          sla.frTotal++
          if (fr <= frDue) sla.frMet++
        }
      } else if (lapsed(frDue, stopped)) {
        sla.frTotal++
      }
    }
    if (resDue !== null) {
      if (resolved !== null) {
        if (inWindow(resolved)) {
          sla.resTotal++
          if (resolved <= resDue) sla.resMet++
        }
      } else if (lapsed(resDue, Math.min(num(r.slaPausedAt) ?? now, stopped))) {
        sla.resTotal++
      }
    }
  }

  // PG returns sums as strings, and null over no rows.
  sla.frTotal += Number(untouched?.fr ?? 0)
  sla.resTotal += Number(untouched?.res ?? 0)

  const counts = [1, 2, 3, 4, 5].map((v) => ratings.filter((n) => n === v).length)
  const distribution = counts as StatsDto['satisfaction']['distribution']
  const ratingSum = ratings.reduce((s, n) => s + n, 0)

  const openAssigned = new Map(openRows.map((r) => [r.assigneeId as string, Number(r.n)]))
  const names = new Map(team.map((m) => [m.id, m.name]))
  const others = [...new Set([...openAssigned.keys(), ...perAgent.keys()])].filter(
    (id) => !names.has(id),
  )
  if (others.length > 0) {
    const parts = await Promise.all(
      chunks(others).map((part) =>
        db.selectFrom('users').select(['id', 'username']).where('id', 'in', part).execute(),
      ),
    )
    for (const u of parts.flat()) names.set(u.id, u.username)
  }
  const agents = [...new Set([...names.keys(), ...others])]
    .map((userId) => {
      const a = perAgent.get(userId)
      return {
        userId,
        name: names.get(userId) ?? '',
        openAssigned: openAssigned.get(userId) ?? 0,
        resolved: a?.resolved ?? 0,
        firstResponseMedianMin: percentile(a?.fr ?? [], 50),
      }
    })
    .sort((x, y) => {
      const a = x.name.toLowerCase()
      const b = y.name.toLowerCase()
      return a < b ? -1 : a > b ? 1 : x.userId < y.userId ? -1 : x.userId > y.userId ? 1 : 0
    })

  return {
    days,
    truncated,
    daily,
    firstResponse: durations(frMinutes),
    resolution: durations(resMinutes),
    sla: {
      firstResponseMetPct: pct(sla.frMet, sla.frTotal),
      resolutionMetPct: pct(sla.resMet, sla.resTotal),
    },
    satisfaction: {
      avg: ratings.length === 0 ? null : Math.round((ratingSum * 100) / ratings.length) / 100,
      count: ratings.length,
      distribution,
    },
    agents,
  }
}

export const STATS_CSV_KINDS = ['daily', 'agents'] as const
export type StatsCsvKind = (typeof STATS_CSV_KINDS)[number]

/** `GET /api/stats.csv`: the daily series or the per-agent table of `computeStats`. */
export async function statsCsv(deps: Deps, days: Days, kind: StatsCsvKind): Promise<string> {
  const s = await computeStats(deps, days)
  const opt = (v: number | null) => (v === null ? '' : String(v))
  if (kind === 'daily') {
    return toCsv([
      ['date', 'created', 'resolved'],
      ...s.daily.map((d) => [d.date, String(d.created), String(d.resolved)]),
    ])
  }
  return toCsv([
    ['userId', 'name', 'openAssigned', 'resolved', 'firstResponseMedianMin'],
    ...s.agents.map((a) => [
      a.userId,
      a.name,
      String(a.openAssigned),
      String(a.resolved),
      opt(a.firstResponseMedianMin),
    ]),
  ])
}
