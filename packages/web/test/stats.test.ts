import type { StatsDto } from '@sub2api-ticket/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../src/i18n'
import Stats from '../src/pages/Stats.vue'
import { SESSION_KEY } from '../src/session'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const tt = (key: string, args?: Record<string, unknown>) =>
  args ? i18n.global.t(key, args) : i18n.global.t(key)

const stats = (over: Partial<StatsDto> = {}): StatsDto => ({
  days: 30,
  truncated: false,
  daily: [
    { date: '2026-12-01', created: 4, resolved: 2 },
    { date: '2026-12-02', created: 0, resolved: 3 },
  ],
  firstResponse: { medianMin: 90, p90Min: 480, count: 12 },
  resolution: { medianMin: null, p90Min: null, count: 0 },
  sla: { firstResponseMetPct: 87.5, resolutionMetPct: null },
  satisfaction: { avg: 4.5, count: 2, distribution: [0, 0, 0, 1, 1] },
  agents: [
    { userId: 'a1', name: 'alice', openAssigned: 3, resolved: 7, firstResponseMedianMin: 30 },
  ],
  ...over,
})

let clicks: HTMLAnchorElement[] = []
beforeEach(() => {
  sessionStorage.setItem(
    SESSION_KEY,
    JSON.stringify({ session: 'tok', expiresAt: Date.now() + 60_000, user: {} }),
  )
  clicks = []
  Object.assign(URL, {
    createObjectURL: vi.fn(() => 'blob:stats'),
    revokeObjectURL: vi.fn(),
  })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicks.push(this)
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  sessionStorage.clear()
})

function stub(handler: (path: string) => Response) {
  const f = vi.fn().mockImplementation(async (p: string) => handler(p))
  vi.stubGlobal('fetch', f)
  return f
}
const paths = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map((c) => c[0] as string)

describe('Stats', () => {
  it('loads 30 days by default and switches between 7, 30 and 90', async () => {
    const f = stub((p) =>
      json(stats({ days: Number(new URL(p, 'http://x').searchParams.get('days')) as 30 })),
    )
    const w = mount(Stats, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(paths(f)).toEqual(['/api/stats?days=30'])
    await w.get('[data-test="days-7"]').trigger('click')
    await flushPromises()
    await w.get('[data-test="days-90"]').trigger('click')
    await flushPromises()
    expect(paths(f)).toEqual(['/api/stats?days=30', '/api/stats?days=7', '/api/stats?days=90'])
    expect(w.get('[data-test="days-90"]').attributes('aria-pressed')).toBe('true')
  })

  it('renders the figures', async () => {
    stub(() => json(stats()))
    const w = mount(Stats, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.get('[data-test="firstResponse-median"]').text()).toBe(
      tt('sla.duration.hm', { h: 1, m: 30 }),
    )
    expect(w.get('[data-test="resolution-median"]').text()).toBe('—')
    expect(w.get('[data-test="sla-first"]').text()).toBe('87.5%')
    expect(w.get('[data-test="sla-resolve"]').text()).toBe('—')
    expect(w.get('[data-test="satisfaction-avg"]').text()).toContain('4.50')
    expect(w.findAll('[data-test="daily-chart"] > div')).toHaveLength(2)
    expect(w.get('[data-test="agent-row"]').text()).toContain('alice')
  })

  it('shows the truncation notice only when truncated', async () => {
    let truncated = false
    stub(() => json(stats({ truncated })))
    const w = mount(Stats, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.find('[data-test="truncated"]').exists()).toBe(false)
    truncated = true
    await w.get('[data-test="days-90"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="truncated"]').text()).toBe(tt('stats.truncated'))
  })

  it('exports CSV through /api/stats.csv with the Bearer header', async () => {
    const f = vi.fn().mockImplementation(async (p: string) =>
      p.startsWith('/api/stats.csv')
        ? new Response('﻿date,created\r\n', {
            status: 200,
            // Only the daily export names itself: the agents one falls back to the page's name.
            headers: p.includes('kind=daily')
              ? {
                  'content-type': 'text/csv; charset=utf-8',
                  'content-disposition': 'attachment; filename="stats-daily.csv"',
                }
              : { 'content-type': 'text/csv; charset=utf-8' },
          })
        : json(stats()),
    )
    vi.stubGlobal('fetch', f)
    const w = mount(Stats, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('[data-test="days-7"]').trigger('click')
    await flushPromises()
    await w.get('[data-test="export-daily"]').trigger('click')
    await flushPromises()
    const call = f.mock.calls.find((c) => (c[0] as string).startsWith('/api/stats.csv'))
    expect(call?.[0]).toBe('/api/stats.csv?days=7&kind=daily')
    expect(new Headers((call?.[1] as RequestInit | undefined)?.headers).get('authorization')).toBe(
      'Bearer tok',
    )
    expect(clicks).toHaveLength(1)
    expect(clicks[0]?.download).toBe('stats-daily.csv')
    expect(clicks[0]?.href).toBe('blob:stats')
    await w.get('[data-test="export-agents"]').trigger('click')
    await flushPromises()
    expect(paths(f)).toContain('/api/stats.csv?days=7&kind=agents')
    expect(clicks[1]?.download).toBe('stats-agents-7d.csv')
  })

  it('shows an export failure as its error message', async () => {
    stub((p) =>
      p.startsWith('/api/stats.csv')
        ? json({ error: { code: 'FORBIDDEN', message: 'no' } }, 403)
        : json(stats()),
    )
    const w = mount(Stats, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('[data-test="export-agents"]').trigger('click')
    await flushPromises()
    expect(w.get('.error-text').text()).toBe(tt('errors.FORBIDDEN'))
    expect(clicks).toHaveLength(0)
  })
})
