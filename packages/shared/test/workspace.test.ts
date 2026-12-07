import { expect, test } from 'vitest'
import {
  AutomationSettings,
  BulkBody,
  DEFAULT_SLA_TARGETS,
  GeneralSettings,
  LimitsSettings,
  MAX_BULK,
  RatingBody,
  SlaSettings,
  StatsQuery,
  WorkspaceSettings,
} from '../src/index'

const general = {
  siteName: 'Help',
  primaryColor: '#2563EB',
  defaultLocale: 'zh',
  timezone: 'Asia/Shanghai',
  openInSiteUrl: '',
}

test('GeneralSettings: strict, IANA time zone, colour, url or empty', () => {
  expect(GeneralSettings.safeParse(general).success).toBe(true)
  expect(GeneralSettings.safeParse({ ...general, extra: 1 }).success).toBe(false)
  expect(GeneralSettings.safeParse({ ...general, timezone: 'Mars/Olympus' }).success).toBe(false)
  expect(GeneralSettings.safeParse({ ...general, primaryColor: '#12345' }).success).toBe(false)
  expect(GeneralSettings.safeParse({ ...general, siteName: 'x'.repeat(61) }).success).toBe(false)
  expect(GeneralSettings.safeParse({ ...general, openInSiteUrl: 'ftp://x' }).success).toBe(false)
  expect(GeneralSettings.safeParse({ ...general, openInSiteUrl: 'https://x.test/a' }).success).toBe(
    true,
  )
})

test('LimitsSettings bounds', () => {
  const ok = {
    ticketsPerHour: 5,
    maxOpenTickets: 10,
    repliesPerHour: 60,
    uploadsPerDay: 300,
    turnstile: { enabled: false, siteKey: '' },
  }
  expect(LimitsSettings.safeParse(ok).success).toBe(true)
  expect(LimitsSettings.safeParse({ ...ok, ticketsPerHour: 0 }).success).toBe(false)
  expect(LimitsSettings.safeParse({ ...ok, ticketsPerHour: 101 }).success).toBe(false)
  expect(LimitsSettings.safeParse({ ...ok, repliesPerHour: 1001 }).success).toBe(false)
  expect(LimitsSettings.safeParse({ ...ok, uploadsPerDay: 1001 }).success).toBe(false)
  expect(
    LimitsSettings.safeParse({ ...ok, turnstile: { ...ok.turnstile, secretKey: null } }).success,
  ).toBe(true)
})

test('SlaSettings: business hours shape, at least one open day', () => {
  const week = [
    { start: '09:00', end: '18:00' },
    { start: '09:00', end: '18:00' },
    { start: '09:00', end: '18:00' },
    { start: '09:00', end: '18:00' },
    { start: '00:00', end: '24:00' },
    null,
    null,
  ]
  const ok = {
    enabled: true,
    targets: DEFAULT_SLA_TARGETS,
    businessHours: { mode: 'custom', week },
  }
  expect(SlaSettings.safeParse(ok).success).toBe(true)
  expect(SlaSettings.safeParse({ ...ok, businessHours: { mode: '24x7' } }).success).toBe(true)
  const allClosed = { ...ok, businessHours: { mode: 'custom', week: Array(7).fill(null) } }
  expect(SlaSettings.safeParse(allClosed).success).toBe(false)
  const backwards = [{ start: '18:00', end: '09:00' }, ...week.slice(1)]
  expect(
    SlaSettings.safeParse({ ...ok, businessHours: { mode: 'custom', week: backwards } }).success,
  ).toBe(false)
  expect(
    SlaSettings.safeParse({ ...ok, businessHours: { mode: 'custom', week: week.slice(1) } })
      .success,
  ).toBe(false)
})

test('automation, workspace, rating, bulk, stats', () => {
  expect(
    AutomationSettings.safeParse({ autoResolveDays: 91, autoCloseDays: 0, autoAssign: 'none' })
      .success,
  ).toBe(false)
  expect(WorkspaceSettings.safeParse({ agentVisibility: 'mine' }).success).toBe(false)
  expect(RatingBody.safeParse({ rating: 6 }).success).toBe(false)
  expect(RatingBody.safeParse({ rating: 5, comment: 'x'.repeat(1001) }).success).toBe(false)
  const numbers = Array.from({ length: MAX_BULK + 1 }, (_, i) => i + 1)
  expect(BulkBody.safeParse({ numbers, action: { status: 'open' } }).success).toBe(false)
  expect(BulkBody.safeParse({ numbers: [1], action: {} }).success).toBe(false)
  expect(StatsQuery.parse({})).toEqual({ days: 30 })
  expect(StatsQuery.parse({ days: '7' })).toEqual({ days: 7 })
  expect(StatsQuery.safeParse({ days: '14' }).success).toBe(false)
})
