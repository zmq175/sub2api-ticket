import { type BusinessDay, SLA_RISK_WINDOW_MS, SlaSettings } from '@sub2api-ticket/shared'
import { describe, expect, test } from 'vitest'
import {
  addBusinessMinutes,
  businessMinutesBetween,
  computeDue,
  type Hours,
  type SlaTicket,
  slaState,
} from '../src/domain/sla'

const MIN = 60_000
const H24: Hours = { mode: '24x7' }
const nineToSix: BusinessDay = { start: '09:00', end: '18:00' }
const weekdays = (timezone: string, day: BusinessDay = nineToSix): Hours => ({
  mode: 'custom',
  week: [day, day, day, day, day, null, null],
  timezone,
})
/** Only one weekday open (index 0 = Monday). */
const onlyDay = (index: number, day: BusinessDay, timezone: string): Hours => ({
  mode: 'custom',
  week: Array.from({ length: 7 }, (_, i) => (i === index ? day : null)),
  timezone,
})
const at = (iso: string) => Date.parse(iso)

describe('addBusinessMinutes', () => {
  test('24x7 is plain elapsed time', () => {
    const t = at('2026-12-07T10:15:30.123Z')
    expect(addBusinessMinutes(t, 90, H24)).toBe(t + 90 * MIN)
    expect(businessMinutesBetween(t, t + 90 * MIN, H24)).toBe(90)
  })

  test('Shanghai weekdays: Friday evening rolls to Monday, weekend start waits for Monday', () => {
    const sh = weekdays('Asia/Shanghai')
    // Friday 2026-12-04 17:30 +08:00 + 60 -> Monday 2026-12-07 09:30 +08:00
    expect(addBusinessMinutes(at('2026-12-04T17:30:00+08:00'), 60, sh)).toBe(
      at('2026-12-07T09:30:00+08:00'),
    )
    // Saturday 2026-12-05 10:00 +08:00 + 30 -> Monday 09:30
    expect(addBusinessMinutes(at('2026-12-05T10:00:00+08:00'), 30, sh)).toBe(
      at('2026-12-07T09:30:00+08:00'),
    )
    // Ending exactly at closing time stays on the same day.
    expect(addBusinessMinutes(at('2026-12-04T17:30:00+08:00'), 30, sh)).toBe(
      at('2026-12-04T18:00:00+08:00'),
    )
  })

  test('New York, DST start 2026-03-08: wall-clock windows, short Sunday', () => {
    const ny = weekdays('America/New_York')
    // Friday 17:00 EST + 120 -> Monday 10:00 EDT (14:00Z, not 15:00Z).
    expect(addBusinessMinutes(at('2026-03-06T17:00:00-05:00'), 120, ny)).toBe(
      at('2026-03-09T10:00:00-04:00'),
    )
    // Sunday 01:00-04:00 local spans the jump: only 2 real hours of business time.
    const sunday = onlyDay(6, { start: '01:00', end: '04:00' }, 'America/New_York')
    const open = at('2026-03-08T01:00:00-05:00')
    expect(businessMinutesBetween(open, at('2026-03-08T04:00:00-04:00'), sunday)).toBe(120)
    expect(addBusinessMinutes(open, 120, sunday)).toBe(at('2026-03-08T04:00:00-04:00'))
    // A full-day window on every day equals elapsed time across the transition.
    const allDay: Hours = {
      mode: 'custom',
      week: Array(7).fill({ start: '00:00', end: '24:00' }),
      timezone: 'America/New_York',
    }
    const midnight = at('2026-03-08T00:00:00-05:00')
    expect(addBusinessMinutes(midnight, 24 * 60, allDay)).toBe(midnight + 24 * 60 * MIN)
  })

  test('New York, DST end 2026-11-01: long Sunday, wall-clock windows', () => {
    const ny = weekdays('America/New_York')
    // Friday 17:00 EDT + 120 -> Monday 10:00 EST (15:00Z).
    expect(addBusinessMinutes(at('2026-10-30T17:00:00-04:00'), 120, ny)).toBe(
      at('2026-11-02T10:00:00-05:00'),
    )
    // Sunday 00:00-03:00 local repeats 01:00-02:00: 4 real hours.
    const sunday = onlyDay(6, { start: '00:00', end: '03:00' }, 'America/New_York')
    const open = at('2026-11-01T00:00:00-04:00')
    const close = at('2026-11-01T03:00:00-05:00')
    expect(businessMinutesBetween(open, close, sunday)).toBe(240)
    expect(addBusinessMinutes(open, 240, sunday)).toBe(close)
  })

  test('Kolkata (+05:30): boundaries are exact to the minute', () => {
    const kol = weekdays('Asia/Kolkata')
    // Tuesday 2026-06-02.
    expect(addBusinessMinutes(at('2026-06-02T17:59:00+05:30'), 1, kol)).toBe(
      at('2026-06-02T18:00:00+05:30'),
    )
    expect(addBusinessMinutes(at('2026-06-02T17:59:00+05:30'), 2, kol)).toBe(
      at('2026-06-03T09:01:00+05:30'),
    )
    expect(addBusinessMinutes(at('2026-06-02T08:59:00+05:30'), 1, kol)).toBe(
      at('2026-06-02T09:01:00+05:30'),
    )
    expect(
      businessMinutesBetween(at('2026-06-02T08:00:00+05:30'), at('2026-06-03T09:01:00+05:30'), kol),
    ).toBe(9 * 60 + 1)
  })

  test('zero minutes is the start itself; between is 0 when a >= b', () => {
    const sh = weekdays('Asia/Shanghai')
    const sat = at('2026-12-05T10:00:00+08:00')
    expect(addBusinessMinutes(sat, 0, sh)).toBe(sat)
    expect(businessMinutesBetween(sat + MIN, sat, sh)).toBe(0)
    expect(businessMinutesBetween(sat, sat, H24)).toBe(0)
    // Entirely outside business hours.
    expect(businessMinutesBetween(sat, at('2026-12-06T23:00:00+08:00'), sh)).toBe(0)
  })

  test('computeDue adds the target plus paused credit', () => {
    const sh = weekdays('Asia/Shanghai')
    const created = at('2026-12-04T17:30:00+08:00')
    expect(computeDue(created, 60, 0, sh)).toBe(at('2026-12-07T09:30:00+08:00'))
    expect(computeDue(created, 60, 30, sh)).toBe(at('2026-12-07T10:00:00+08:00'))
    expect(computeDue(created, 60, 30, H24)).toBe(created + 90 * MIN)
  })

  test('businessMinutesBetween inverts addBusinessMinutes (200 seeded cases)', () => {
    // mulberry32, fixed seed.
    let seed = 0x5eed1234
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
    const zones = [
      'UTC',
      'Asia/Shanghai',
      'Asia/Kolkata',
      'America/New_York',
      'Europe/Berlin',
      'Australia/Lord_Howe',
    ]
    const hhmm = (m: number) =>
      m === 1440
        ? '24:00'
        : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
    const randomDay = (): BusinessDay => {
      if (rand() < 0.3) return null
      const start = Math.floor(rand() * 47) * 30
      const end = start + 30 + Math.floor(rand() * ((1440 - start) / 30)) * 30
      return { start: hhmm(start), end: hhmm(Math.min(end, 1440)) }
    }
    const from = at('2026-01-01T00:00:00Z')
    const span = 365 * 24 * 60 * MIN
    for (let i = 0; i < 200; i++) {
      let hours: Hours = H24
      if (rand() < 0.85) {
        const week = Array.from({ length: 7 }, randomDay)
        if (!week.some(Boolean)) week[0] = nineToSix
        hours = { mode: 'custom', week, timezone: pick(zones) }
      }
      const s = from + Math.floor(rand() * span)
      const m = Math.floor(rand() * 20_000)
      const end = addBusinessMinutes(s, m, hours)
      expect(end).toBeGreaterThanOrEqual(s)
      expect(businessMinutesBetween(s, end, hours), JSON.stringify({ s, m, hours })).toBe(m)
    }
  })
})

describe('SlaSettings schema', () => {
  const base = {
    enabled: true,
    targets: {
      low: { firstResponseMinutes: 1, resolveMinutes: 1 },
      normal: { firstResponseMinutes: 1, resolveMinutes: 1 },
      high: { firstResponseMinutes: 1, resolveMinutes: 1 },
      urgent: { firstResponseMinutes: 1, resolveMinutes: 1 },
    },
  }
  test('a custom week with no open day is rejected', () => {
    const r = SlaSettings.safeParse({
      ...base,
      businessHours: { mode: 'custom', week: Array(7).fill(null) },
    })
    expect(r.success).toBe(false)
  })
  test('a custom week with one open day is accepted', () => {
    const r = SlaSettings.safeParse({
      ...base,
      businessHours: { mode: 'custom', week: [nineToSix, null, null, null, null, null, null] },
    })
    expect(r.success).toBe(true)
  })
})

describe('slaState', () => {
  const now = at('2026-12-07T12:00:00Z')
  const t = (o: Partial<SlaTicket>): SlaTicket => ({
    status: 'open',
    firstResponseAt: null,
    firstResponseDueAt: now + 5 * 3_600_000,
    resolvedAt: null,
    resolveDueAt: now + 24 * 3_600_000,
    slaPausedAt: null,
    ...o,
  })

  test('none: no deadlines', () => {
    expect(slaState(t({ firstResponseDueAt: null, resolveDueAt: null }), now)).toBe('none')
  })
  test('paused: waiting for the user', () => {
    expect(slaState(t({ status: 'waiting_user', slaPausedAt: now - MIN }), now)).toBe('paused')
  })
  test('met: resolved with both targets on time', () => {
    expect(
      slaState(t({ status: 'resolved', firstResponseAt: now - 2, resolvedAt: now - 1 }), now),
    ).toBe('met')
    expect(
      slaState(
        t({ status: 'closed', firstResponseAt: now - 2, resolvedAt: now - 1 }),
        now + 48 * 3_600_000,
      ),
    ).toBe('met')
  })
  test('breached: resolved with a late first response', () => {
    expect(
      slaState(
        t({
          status: 'resolved',
          firstResponseDueAt: now - 10,
          firstResponseAt: now - 5,
          resolvedAt: now - 1,
        }),
        now,
      ),
    ).toBe('breached')
  })
  test('breached: an open deadline has passed', () => {
    expect(slaState(t({ firstResponseDueAt: now - 1 }), now)).toBe('breached')
  })
  test('at_risk: the earliest open deadline is within the window', () => {
    expect(slaState(t({ firstResponseDueAt: now + SLA_RISK_WINDOW_MS }), now)).toBe('at_risk')
    // A done first response no longer counts; the resolve deadline does.
    expect(
      slaState(
        t({
          status: 'in_progress',
          firstResponseAt: now - 10,
          firstResponseDueAt: now - 5,
          resolveDueAt: now + 30 * MIN,
        }),
        now,
      ),
    ).toBe('at_risk')
  })
  test('ok: deadlines are further away', () => {
    expect(slaState(t({ firstResponseDueAt: now + SLA_RISK_WINDOW_MS + 1 }), now)).toBe('ok')
  })
})
