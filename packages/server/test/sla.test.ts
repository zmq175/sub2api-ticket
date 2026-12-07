import { type BusinessDay, SLA_RISK_WINDOW_MS, SlaSettings } from '@sub2api-ticket/shared'
import { describe, expect, test, vi } from 'vitest'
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

describe('DST gaps at window boundaries', () => {
  test('New York 02:30 on 2026-03-08 does not exist: it is 03:30 EDT', () => {
    const sunday = onlyDay(6, { start: '02:30', end: '04:00' }, 'America/New_York')
    // Window is 03:30-04:00 EDT: 30 real minutes.
    expect(
      businessMinutesBetween(
        at('2026-03-08T00:00:00-05:00'),
        at('2026-03-08T12:00:00-04:00'),
        sunday,
      ),
    ).toBe(30)
    expect(addBusinessMinutes(at('2026-03-08T00:00:00-05:00'), 1, sunday)).toBe(
      at('2026-03-08T03:31:00-04:00'),
    )
  })

  test('Santiago, DST starts at 00:00 on 2026-09-06: 24:00 Saturday is 01:00 Sunday', () => {
    // Saturday 2026-09-05 09:00 (-04:00) to midnight, which jumps to 01:00 (-03:00) = 04:00Z.
    const saturday = onlyDay(5, { start: '09:00', end: '24:00' }, 'America/Santiago')
    const open = at('2026-09-05T09:00:00-04:00')
    expect(businessMinutesBetween(open, at('2026-09-06T12:00:00Z'), saturday)).toBe(900)
    expect(addBusinessMinutes(open, 900, saturday)).toBe(at('2026-09-06T04:00:00Z'))
  })

  test('Santiago, Sunday 00:00-09:00 on the DST-start day is 8 hours', () => {
    const sunday = onlyDay(6, { start: '00:00', end: '09:00' }, 'America/Santiago')
    expect(
      businessMinutesBetween(at('2026-09-05T12:00:00Z'), at('2026-09-06T23:00:00Z'), sunday),
    ).toBe(480)
    expect(addBusinessMinutes(at('2026-09-05T12:00:00Z'), 1, sunday)).toBe(
      at('2026-09-06T04:01:00Z'),
    )
  })
})

describe('DST gaps east of UTC', () => {
  test('Berlin 2026-03-29: 02:30 does not exist, the 02:30-04:00 window is 03:30-04:00 CEST', () => {
    const sunday = onlyDay(6, { start: '02:30', end: '04:00' }, 'Europe/Berlin')
    const from = at('2026-03-28T12:00:00Z')
    expect(businessMinutesBetween(from, at('2026-03-29T12:00:00Z'), sunday)).toBe(30)
    expect(addBusinessMinutes(from, 1, sunday)).toBe(at('2026-03-29T01:31:00Z'))
  })

  test('Cairo, DST starts at 00:00 on Friday 2026-04-24 (22:00Z Thursday)', () => {
    const thursday = onlyDay(3, { start: '09:00', end: '24:00' }, 'Africa/Cairo')
    const friday = onlyDay(4, { start: '00:00', end: '09:00' }, 'Africa/Cairo')
    const from = at('2026-04-23T00:00:00Z')
    // 09:00 EET (07:00Z) to "24:00" = 01:00 EEST (22:00Z).
    expect(businessMinutesBetween(from, at('2026-04-24T12:00:00Z'), thursday)).toBe(900)
    // "00:00" = 01:00 EEST (22:00Z Thursday) to 09:00 EEST (06:00Z).
    expect(businessMinutesBetween(from, at('2026-04-25T12:00:00Z'), friday)).toBe(480)
    expect(addBusinessMinutes(from, 1, friday)).toBe(at('2026-04-23T22:01:00Z'))
  })

  test('Lord Howe 2026-10-04: 30-minute jump from 02:00 to 02:30', () => {
    const from = at('2026-10-03T00:00:00Z')
    const to = at('2026-10-05T00:00:00Z')
    const two = onlyDay(6, { start: '02:00', end: '03:00' }, 'Australia/Lord_Howe')
    const twoFifteen = onlyDay(6, { start: '02:15', end: '03:00' }, 'Australia/Lord_Howe')
    expect(businessMinutesBetween(from, to, two)).toBe(30)
    expect(businessMinutesBetween(from, to, twoFifteen)).toBe(15)
  })

  test('Chatham 2026-09-27: 02:45 +12:45 jumps to 03:45 +13:45', () => {
    const sunday = onlyDay(6, { start: '03:00', end: '05:00' }, 'Pacific/Chatham')
    expect(
      businessMinutesBetween(at('2026-09-25T00:00:00Z'), at('2026-09-28T00:00:00Z'), sunday),
    ).toBe(60)
  })
})

describe('long targets stay cheap', () => {
  test('1,000,000 minutes on weekday 09:00-18:00 is exact', () => {
    const sh = weekdays('Asia/Shanghai')
    const ny = weekdays('America/New_York')
    // 1,000,000 = 1851 full days of 540 + 460: 370 weeks and a day after Monday, then 16:40.
    const due = addBusinessMinutes(at('2026-12-07T09:00:00+08:00'), 1_000_000, sh)
    const nyDue = addBusinessMinutes(at('2026-12-07T09:00:00-05:00'), 1_000_000, ny)
    expect(due).toBe(at('2034-01-10T16:40:00+08:00'))
    expect(businessMinutesBetween(at('2026-12-07T09:00:00-05:00'), nyDue, ny)).toBe(1_000_000)
  })

  test('1,000,000 minutes is cheap in cold zones (a fresh Workers isolate)', () => {
    // Ruling T3-3: what counts is the cost a fresh isolate pays, with the per-zone formatter and
    // offset table still empty. Each zone below is touched nowhere else in this file, so it starts
    // cold. Wall-clock time is noisy on shared CI runners, so the regression guard counts the
    // expensive work instead: every Intl `format` call. With the offset table a cold zone needs a
    // ~560 probes for ~8 years of business days; without it (one lookup per offset query)
    // it needs ~7,400, and the per-day lookups this replaced cost 35-71 ms per zone.
    const zones = [
      'Europe/London',
      'America/Chicago',
      'Australia/Sydney',
      'America/Halifax',
      'Pacific/Auckland',
    ]
    const start = at('2026-12-07T12:00:00Z')
    // `format` is a bound-function getter on the prototype (ECMA-402), typed by TS as a method.
    const proto = Intl.DateTimeFormat.prototype as unknown as { format: unknown }
    const getter = vi.spyOn(proto, 'format', 'get')
    const calls: number[] = []
    const dues: number[] = []
    const t0 = performance.now()
    try {
      for (const z of zones) {
        const before = getter.mock.calls.length
        dues.push(addBusinessMinutes(start, 1_000_000, weekdays(z)))
        calls.push(getter.mock.calls.length - before)
      }
    } finally {
      getter.mockRestore()
    }
    const elapsed = performance.now() - t0
    for (const [i, z] of zones.entries()) {
      expect(businessMinutesBetween(start, dues[i] as number, weekdays(z))).toBe(1_000_000)
    }
    for (const n of calls) expect(n).toBeLessThan(1500)
    // Generous smoke bound only (~5 ms per zone locally); the call count above is the real guard.
    expect(elapsed / zones.length).toBeLessThan(100)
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
    closedAt: null,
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
  // Ruling T8-3: same miss rule as the statistics. A deadline without its event counts as missed
  // only if it lapsed before the ticket stopped (resolved/closed; for resolution also paused).
  describe('stopped tickets without the event', () => {
    const H = 3_600_000
    const later = now + 48 * H
    test('closed before the first-response due, no reply: not breached', () => {
      expect(
        slaState(t({ status: 'closed', closedAt: now - H, firstResponseDueAt: now }), later),
      ).toBe('met')
    })
    test('closed after the first-response due, no reply: breached', () => {
      expect(
        slaState(
          t({ status: 'closed', closedAt: now - H, firstResponseDueAt: now - 2 * H }),
          later,
        ),
      ).toBe('breached')
    })
    test('resolved before the first-response due, no reply: not breached; after it: breached', () => {
      const resolved = { status: 'resolved' as const, resolvedAt: now - H }
      expect(slaState(t({ ...resolved, firstResponseDueAt: now }), later)).toBe('met')
      expect(slaState(t({ ...resolved, firstResponseDueAt: now - 2 * H }), later)).toBe('breached')
    })
    test('closed without resolving before the resolution due: not breached; after it: breached', () => {
      const closed = { status: 'closed' as const, firstResponseAt: now - 3 * H, closedAt: now - H }
      expect(slaState(t({ ...closed, resolveDueAt: now }), later)).toBe('met')
      expect(slaState(t({ ...closed, resolveDueAt: now - 2 * H }), later)).toBe('breached')
    })
    test('the resolution clock also stops at the pause', () => {
      const closed = { status: 'closed' as const, firstResponseAt: now - 4 * H, closedAt: now - H }
      // Paused (waiting on the user) before the due, then closed after it: not breached.
      expect(
        slaState(t({ ...closed, slaPausedAt: now - 3 * H, resolveDueAt: now - 2 * H }), later),
      ).toBe('met')
      // Paused after the due: breached.
      expect(
        slaState(t({ ...closed, slaPausedAt: now - 2 * H, resolveDueAt: now - 3 * H }), later),
      ).toBe('breached')
    })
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
