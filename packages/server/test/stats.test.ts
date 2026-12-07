import { afterAll, describe, expect, test } from 'vitest'
import { computeStats, percentile, statsWindow } from '../src/domain/stats'
import { uuidv7 } from '../src/ids'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const MIN = 60_000
/** A Shanghai wall-clock time, e.g. sh('12-01T09:00'). */
const sh = (s: string) => Date.parse(`2026-${s}:00+08:00`)
const NOW = sh('12-07T10:00')

describe('percentile (nearest rank)', () => {
  test('P = the ceil(p·n)-th smallest value; null when empty', () => {
    expect(percentile([], 50)).toBeNull()
    expect(percentile([7], 90)).toBe(7)
    expect(percentile([60, 5, 10, 15, 20, 30, 40, 50], 50)).toBe(20) // 4th of 8
    expect(percentile([60, 5, 10, 15, 20, 30, 40, 50], 90)).toBe(60) // ceil(7.2) = 8th
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9) // 9th of 10
    expect(percentile([3, 1, 2], 50)).toBe(2) // ceil(1.5) = 2nd
    // ceil(0.9 · 70) = 63rd
    expect(
      percentile(
        Array.from({ length: 70 }, (_, i) => i + 1),
        90,
      ),
    ).toBe(63)
  })
})

describe.each(dialectsUnderTest())('stats (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    c.advance(NOW - c.deps.now())
    const user = await loginAs(c, { id: 10, email: 'requester@x.com' })
    const admin = await loginAs(c, { id: 1, email: 'boss@x.com', role: 'admin' })
    const a1 = await loginAs(c, { id: 21, email: 'alice@x.com', role: 'agent' })
    const a2 = await loginAs(c, { id: 22, email: 'bob@x.com', role: 'agent' })
    const a3 = await loginAs(c, { id: 23, email: 'carol@x.com', role: 'agent' })
    const gone = await loginAs(c, { id: 24, email: 'dave@x.com', role: 'agent' })
    await c.db
      .updateTable('teamMembers')
      .set({ active: 0 })
      .where('userId', '=', gone.userId)
      .execute()
    const categoryId = await seedCategory(c)
    await c.db
      .insertInto('settings')
      .values({
        key: 'general',
        valueJson: JSON.stringify({ timezone: 'Asia/Shanghai' }),
        updatedAt: NOW,
      })
      .execute()
    let number = 0
    const insert = async (t: {
      created: number
      fr?: number
      rs?: number
      status: string
      assignee?: string
      frDue?: number
      resDue?: number
      paused?: number
      rating?: number
      ratedAt?: number
      closedAt?: number
    }) => {
      const fr = t.fr === undefined ? null : t.created + t.fr * MIN
      const rs = t.rs === undefined ? null : t.created + t.rs * MIN
      const last = Math.max(t.created, fr ?? 0, rs ?? 0, t.ratedAt ?? 0, t.closedAt ?? 0)
      number++
      await c.db
        .insertInto('tickets')
        .values({
          id: uuidv7(),
          number,
          requesterId: user.userId,
          subject: `T${number}`,
          categoryId,
          priority: 'normal',
          status: t.status,
          assigneeId: t.assignee ?? null,
          contextJson: null,
          createdAt: t.created,
          updatedAt: last,
          lastActivityAt: last,
          firstResponseAt: fr,
          resolvedAt: rs,
          closedAt: t.closedAt ?? null,
          lastUserReplyAt: null,
          lastAgentReplyAt: fr,
          firstResponseDueAt: t.frDue === undefined ? null : t.created + t.frDue * MIN,
          resolveDueAt: t.resDue === undefined ? null : t.created + t.resDue * MIN,
          slaPausedAt: t.paused ?? null,
          rating: t.rating ?? null,
          ratingComment: null,
          ratedAt: t.ratedAt ?? null,
          statusChangedAt: last,
        })
        .execute()
    }
    const get = (s: { session: string }, path: string) =>
      c.app.request(path, { headers: { authorization: `Bearer ${s.session}` } })
    return { ...c, user, admin, a1, a2, a3, insert, get }
  }

  /**
   * Ten tickets created in the 7-day window (Shanghai days 12-01 … 12-07), one created before it
   * but resolved and rated inside it, and two that lie wholly outside (one still open).
   */
  async function seed(c: Awaited<ReturnType<typeof setup>>) {
    const A1 = c.a1.userId
    const A2 = c.a2.userId
    // T0: created before the window; resolved (late) and rated inside it.
    await c.insert({
      created: sh('11-30T20:00'),
      fr: 30,
      rs: 720,
      status: 'closed',
      closedAt: sh('12-01T09:30'),
      assignee: A2,
      frDue: 60,
      resDue: 240,
      rating: 2,
      ratedAt: sh('12-01T09:00'),
    })
    // T1
    await c.insert({
      created: sh('12-01T09:00'),
      fr: 10,
      rs: 60,
      status: 'closed',
      closedAt: sh('12-01T12:00'),
      assignee: A1,
      frDue: 30,
      resDue: 120,
      rating: 5,
      ratedAt: sh('12-01T11:00'),
    })
    // T2: 07:00 in Shanghai is still 12-01 in UTC.
    await c.insert({
      created: sh('12-02T07:00'),
      fr: 20,
      rs: 200,
      status: 'resolved',
      assignee: A1,
      frDue: 30,
      resDue: 120,
      rating: 4,
      ratedAt: sh('12-02T12:00'),
    })
    // T3
    await c.insert({
      created: sh('12-02T23:30'),
      fr: 30,
      rs: 1000,
      status: 'closed',
      closedAt: sh('12-04T10:30'),
      assignee: A2,
      frDue: 15,
      resDue: 2000,
      rating: 3,
      ratedAt: sh('12-04T10:00'),
    })
    // T4: resolution deadline passed while unresolved.
    await c.insert({
      created: sh('12-03T12:00'),
      fr: 40,
      status: 'in_progress',
      assignee: A2,
      frDue: 60,
      resDue: 600,
    })
    // T5: waiting for the user (paused): its passed deadline does not count.
    await c.insert({
      created: sh('12-04T08:00'),
      fr: 50,
      status: 'waiting_user',
      assignee: A1,
      resDue: 600,
      paused: sh('12-04T09:00'),
    })
    // T6: never answered, first-response deadline passed.
    await c.insert({ created: sh('12-05T15:00'), status: 'open', frDue: 60, resDue: 10_000 })
    // T7: no SLA. 00:10 in Shanghai is 12-05 in UTC.
    await c.insert({
      created: sh('12-06T00:10'),
      fr: 60,
      rs: 120,
      status: 'resolved',
      assignee: A1,
      rating: 5,
      ratedAt: sh('12-06T05:00'),
    })
    // T8: first-response deadline still ahead.
    await c.insert({ created: sh('12-07T09:00'), status: 'open', frDue: 120 })
    // T9
    await c.insert({
      created: sh('12-06T10:00'),
      fr: 5,
      rs: 30,
      status: 'closed',
      closedAt: sh('12-06T11:00'),
      assignee: A2,
      frDue: 60,
      resDue: 60,
    })
    // T10: 01:00 in Shanghai is 12-06 in UTC.
    await c.insert({ created: sh('12-07T01:00'), fr: 15, status: 'in_progress', assignee: A1 })
    // Wholly outside the window: a closed, rated ticket and an open one (still assigned).
    await c.insert({
      created: sh('11-20T10:00'),
      fr: 10,
      rs: 100,
      status: 'closed',
      closedAt: sh('11-21T10:00'),
      assignee: A1,
      frDue: 5,
      resDue: 50,
      rating: 1,
      ratedAt: sh('11-21T09:00'),
    })
    await c.insert({ created: sh('11-10T10:00'), status: 'in_progress', assignee: A1 })
  }

  test('7 days: Shanghai day buckets, nearest-rank durations, SLA %, ratings, agents', async () => {
    const c = await setup()
    await seed(c)
    const r = await c.get(c.a1, '/api/stats?days=7')
    expect(r.status).toBe(200)
    const s = await j(r)
    expect(s).toEqual({
      days: 7,
      truncated: false,
      daily: [
        { date: '2026-12-01', created: 1, resolved: 2 },
        { date: '2026-12-02', created: 2, resolved: 1 },
        { date: '2026-12-03', created: 1, resolved: 1 },
        { date: '2026-12-04', created: 1, resolved: 0 },
        { date: '2026-12-05', created: 1, resolved: 0 },
        { date: '2026-12-06', created: 2, resolved: 2 },
        { date: '2026-12-07', created: 2, resolved: 0 },
      ],
      // First responses in the window: 5 10 15 20 30 40 50 60.
      firstResponse: { medianMin: 20, p90Min: 60, count: 8 },
      // Resolutions in the window: 30 60 120 200 720 1000.
      resolution: { medianMin: 120, p90Min: 1000, count: 6 },
      // First response: T1 T2 T4 T9 met; T3 late, T6 unanswered past due → 4/6.
      // Resolution: T1 T3 T9 met; T0 T2 late, T4 overdue → 3/6.
      sla: { firstResponseMetPct: 66.7, resolutionMetPct: 50 },
      satisfaction: { avg: 3.8, count: 5, distribution: [0, 1, 1, 1, 2] },
      agents: [
        {
          userId: c.a1.userId,
          name: 'alice',
          openAssigned: 3,
          resolved: 3,
          firstResponseMedianMin: 20,
        },
        {
          userId: c.a2.userId,
          name: 'bob',
          openAssigned: 1,
          resolved: 3,
          firstResponseMedianMin: 30,
        },
        {
          userId: c.a3.userId,
          name: 'carol',
          openAssigned: 0,
          resolved: 0,
          firstResponseMedianMin: null,
        },
      ],
    })
  })

  test('an empty window: zero buckets, null medians and percentages', async () => {
    const c = await setup()
    const s = await j(await c.get(c.admin, '/api/stats?days=30'))
    expect(s.days).toBe(30)
    expect(s.daily).toHaveLength(30)
    expect(s.daily[0].date).toBe('2026-11-08')
    expect(s.daily.at(-1)).toEqual({ date: '2026-12-07', created: 0, resolved: 0 })
    expect(s.firstResponse).toEqual({ medianMin: null, p90Min: null, count: 0 })
    expect(s.resolution).toEqual({ medianMin: null, p90Min: null, count: 0 })
    expect(s.sla).toEqual({ firstResponseMetPct: null, resolutionMetPct: null })
    expect(s.satisfaction).toEqual({ avg: null, count: 0, distribution: [0, 0, 0, 0, 0] })
    expect(s.truncated).toBe(false)
  })

  test('days defaults to 30 and must be 7, 30 or 90; users get 403', async () => {
    const c = await setup()
    expect((await j(await c.get(c.a1, '/api/stats'))).days).toBe(30)
    expect((await j(await c.get(c.a1, '/api/stats?days=90'))).daily).toHaveLength(90)
    for (const days of ['14', '0', 'x', '7.0']) {
      const r = await c.get(c.a1, `/api/stats?days=${days}`)
      expect(r.status).toBe(400)
      expect((await j(r)).error.code).toBe('VALIDATION_FAILED')
    }
    const r = await c.get(c.user, '/api/stats?days=7')
    expect(r.status).toBe(403)
    expect((await j(r)).error.code).toBe('FORBIDDEN')
    expect((await c.get(c.user, '/api/stats.csv?days=7&kind=daily')).status).toBe(403)
  })

  /** Minutes from `created` to the Shanghai time `at` (for due offsets). */
  const until = (created: number, at: string) => (sh(at) - created) / MIN

  test('running tickets untouched since before the window still miss deadlines inside it', async () => {
    const c = await setup()
    // Met in the window (main read): first response 10/30, resolution 60/120.
    await c.insert({
      created: sh('12-03T10:00'),
      fr: 10,
      rs: 60,
      status: 'resolved',
      frDue: 30,
      resDue: 120,
    })
    // All below: last activity before the window (12-01 00:00).
    const created = sh('11-25T10:00')
    // Never answered, first-response deadline 12-02 → a miss.
    await c.insert({ created, status: 'open', frDue: until(created, '12-02T10:00') })
    // Answered before the window, resolution deadline 12-03 → a miss.
    await c.insert({
      created,
      fr: 30,
      status: 'in_progress',
      resDue: until(created, '12-03T10:00'),
    })
    // Paused (waiting for the user) before its resolution deadline: not a miss.
    await c.insert({
      created,
      fr: 30,
      status: 'waiting_user',
      paused: sh('11-26T00:00'),
      resDue: until(created, '12-03T10:00'),
    })
    // Resolved / closed before the window: their clocks had stopped, no miss.
    await c.insert({
      created,
      rs: 60,
      status: 'resolved',
      frDue: until(created, '12-02T10:00'),
      resDue: until(created, '12-02T10:00'),
    })
    await c.insert({
      created,
      status: 'closed',
      closedAt: created + 60 * MIN,
      frDue: until(created, '12-02T10:00'),
      resDue: until(created, '12-02T10:00'),
    })
    // Deadlines before the window or still ahead: not settled in it.
    await c.insert({
      created,
      status: 'open',
      frDue: until(created, '11-30T10:00'),
      resDue: until(created, '12-09T10:00'),
    })
    const s = await j(await c.get(c.a1, '/api/stats?days=7'))
    expect(s.sla).toEqual({ firstResponseMetPct: 50, resolutionMetPct: 50 })
  })

  test('a later status change does not erase a miss incurred in the window', async () => {
    const c = await setup()
    await c.insert({
      created: sh('12-03T10:00'),
      fr: 10,
      rs: 60,
      status: 'resolved',
      frDue: 30,
      resDue: 120,
    })
    const created = sh('12-02T10:00')
    // Closed unanswered and unresolved after both deadlines: two misses.
    await c.insert({
      created,
      status: 'closed',
      closedAt: sh('12-05T10:00'),
      frDue: until(created, '12-02T11:00'),
      resDue: until(created, '12-04T10:00'),
    })
    // Paused for the user after the resolution deadline: a miss.
    await c.insert({
      created,
      fr: 10,
      status: 'waiting_user',
      paused: sh('12-05T10:00'),
      resDue: until(created, '12-04T10:00'),
    })
    // Paused before it (the deadline moves on resume): not a miss.
    await c.insert({
      created,
      fr: 10,
      status: 'waiting_user',
      paused: sh('12-03T10:00'),
      resDue: until(created, '12-04T10:00'),
    })
    // Closed before both deadlines: nothing to settle.
    await c.insert({
      created,
      status: 'closed',
      closedAt: sh('12-03T10:00'),
      frDue: until(created, '12-04T10:00'),
      resDue: until(created, '12-04T10:00'),
    })
    // Resolved without a public reply before its first-response deadline: not a miss.
    await c.insert({
      created,
      rs: 60,
      status: 'resolved',
      frDue: until(created, '12-03T10:00'),
    })
    const s = await j(await c.get(c.a1, '/api/stats?days=7'))
    // First response: met 1, missed 1. Resolution: met 1, missed 2.
    expect(s.sla).toEqual({ firstResponseMetPct: 50, resolutionMetPct: 33.3 })
  })

  test('America/New_York across the 25-hour 2026-11-01: window start and day labels', async () => {
    const c = await setup()
    await c.db
      .updateTable('settings')
      .set({ valueJson: JSON.stringify({ timezone: 'America/New_York' }) })
      .where('key', '=', 'general')
      .execute()
    const now = Date.parse('2026-11-03T12:00:00-05:00')
    c.advance(now - c.deps.now())
    const w = statsWindow(now, 7, 'America/New_York')
    // Local midnight of 10-28 is still daylight time (UTC-4).
    expect(w.from).toBe(Date.parse('2026-10-28T00:00:00-04:00'))
    expect(new Date(w.firstDay * 86_400_000).toISOString().slice(0, 10)).toBe('2026-10-28')
    const ny = (s: string) => Date.parse(s)
    await c.insert({ created: ny('2026-10-27T23:59:00-04:00'), status: 'open' }) // before
    await c.insert({ created: ny('2026-10-28T00:00:00-04:00'), status: 'open' }) // first instant
    await c.insert({ created: ny('2026-11-01T01:30:00-04:00'), status: 'open' }) // 01:30 EDT
    await c.insert({ created: ny('2026-11-01T01:30:00-05:00'), status: 'open' }) // 01:30 EST
    await c.insert({ created: ny('2026-11-01T23:30:00-05:00'), status: 'open' }) // hour 25
    await c.insert({ created: ny('2026-11-02T00:30:00-05:00'), status: 'open' })
    const s = await computeStats(c.deps, 7)
    expect(s.daily.map((d) => [d.date, d.created])).toEqual([
      ['2026-10-28', 1],
      ['2026-10-29', 0],
      ['2026-10-30', 0],
      ['2026-10-31', 0],
      ['2026-11-01', 3],
      ['2026-11-02', 1],
      ['2026-11-03', 0],
    ])
  })

  test('more tickets than the read cap: the most recently active are used, truncated: true', async () => {
    const c = await setup()
    await seed(c)
    // T8 (09:00), T10 (01:00) and T9 (11:00 on 12-06) are the three most recently active.
    const s = await computeStats(c.deps, 7, { maxTickets: 3 })
    expect(s.truncated).toBe(true)
    expect(s.daily.reduce((n, x) => n + x.created, 0)).toBe(3)
    expect(s.firstResponse.count).toBe(2)
    const full = await computeStats(c.deps, 7, { maxTickets: 12 })
    expect(full.truncated).toBe(false)
  })

  test('CSV exports: daily and agents, BOM, CRLF and a file name', async () => {
    const c = await setup()
    await seed(c)
    const daily = await c.get(c.a2, '/api/stats.csv?days=7&kind=daily')
    expect(daily.status).toBe(200)
    expect(daily.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(daily.headers.get('content-disposition')).toBe(
      'attachment; filename="stats-daily-7d.csv"',
    )
    const body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      await daily.arrayBuffer(),
    )
    expect(body.startsWith('﻿')).toBe(true)
    expect(body.slice(1).split('\r\n')).toEqual([
      'date,created,resolved',
      '2026-12-01,1,2',
      '2026-12-02,2,1',
      '2026-12-03,1,1',
      '2026-12-04,1,0',
      '2026-12-05,1,0',
      '2026-12-06,2,2',
      '2026-12-07,2,0',
      '',
    ])

    const agents = await c.get(c.admin, '/api/stats.csv?days=7&kind=agents')
    expect(agents.headers.get('content-disposition')).toBe(
      'attachment; filename="stats-agents-7d.csv"',
    )
    expect((await agents.text()).replace(/^﻿/, '').split('\r\n')).toEqual([
      'userId,name,openAssigned,resolved,firstResponseMedianMin',
      `${c.a1.userId},alice,3,3,20`,
      `${c.a2.userId},bob,1,3,30`,
      `${c.a3.userId},carol,0,0,`,
      '',
    ])

    for (const q of ['days=7', 'days=7&kind=x', 'days=8&kind=daily']) {
      expect((await c.get(c.admin, `/api/stats.csv?${q}`)).status).toBe(400)
    }
  })
})
