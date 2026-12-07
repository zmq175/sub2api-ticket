import type { AuditDto } from '@sub2api-ticket/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../src/i18n'
import AuditLog from '../src/pages/AuditLog.vue'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const row = (i: number, actor: AuditDto['actor'] = { id: 'u1', name: 'alice' }): AuditDto => ({
  id: `a${i}`,
  actor,
  action: 'settings.update',
  targetType: 'settings',
  targetId: 'general',
  data: { key: 'general' },
  createdAt: 1_700_000_000_000 + i,
})

let clicks: HTMLAnchorElement[] = []
beforeEach(() => {
  clicks = []
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:audit'), revokeObjectURL: vi.fn() })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicks.push(this)
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stub() {
  const f = vi.fn().mockImplementation(async (p: string) => {
    if (p === '/api/admin/team')
      return json([
        { id: 'm1', userId: 'u1', email: 'a@x.test', username: 'alice', role: 'admin' },
        { id: 'm2', userId: null, email: 'p@x.test', username: null, role: 'agent', pending: true },
      ])
    if (p.startsWith('/api/admin/audit.csv'))
      return new Response('﻿time,action\r\n', { headers: { 'content-type': 'text/csv' } })
    return json({ items: [row(1), row(2, null)], total: 45, page: 1, pageSize: 20 })
  })
  vi.stubGlobal('fetch', f)
  return f
}
const auditCalls = (f: ReturnType<typeof vi.fn>) =>
  f.mock.calls
    .map((c) => c[0] as string)
    .filter((p) => p.startsWith('/api/admin/audit?'))
    .map((p) => Object.fromEntries(new URLSearchParams(p.split('?')[1])))

/** Local midnight of a date, as the page computes it. */
const day = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime()

describe('AuditLog', () => {
  it('loads the first page and renders actors (null actor = system)', async () => {
    const f = stub()
    const w = mount(AuditLog, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(auditCalls(f)).toEqual([{ page: '1', pageSize: '20' }])
    const rows = w.findAll('[data-test="audit-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.text()).toContain('alice')
    expect(rows[0]?.text()).toContain('settings.update')
    expect(rows[0]?.text()).toContain('{"key":"general"}')
    expect(rows[1]?.text()).toContain(i18n.global.t('audit.system'))
    // Only members linked to a user can be picked as actor.
    expect(w.findAll('#audit-actor option').map((o) => o.attributes('value'))).toEqual(['', 'u1'])
  })

  it('sends the filters and resets to page 1; pages keep the filters', async () => {
    const f = stub()
    const w = mount(AuditLog, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('#audit-action').setValue(' ticket.update ')
    await w.get('#audit-actor').setValue('u1')
    await w.get('#audit-target-type').setValue('ticket')
    await w.get('#audit-from').setValue('2026-12-01')
    await w.get('#audit-to').setValue('2026-12-03')
    await w.get('#audit-filters').trigger('submit')
    await flushPromises()
    const filtered = {
      action: 'ticket.update',
      actorId: 'u1',
      targetType: 'ticket',
      from: String(day(2026, 12, 1)),
      to: String(day(2026, 12, 4) - 1),
    }
    expect(auditCalls(f)[1]).toEqual({ ...filtered, page: '1', pageSize: '20' })
    // Next page (45 rows = 3 pages).
    const next = w.findAll('button').find((b) => b.text() === i18n.global.t('common.next'))
    await next?.trigger('click')
    await flushPromises()
    expect(auditCalls(f)[2]).toEqual({ ...filtered, page: '2', pageSize: '20' })
    // A new filter goes back to page 1.
    await w.get('#audit-action').setValue('')
    await w.get('#audit-filters').trigger('submit')
    await flushPromises()
    const last = auditCalls(f).at(-1)
    expect(last?.page).toBe('1')
    expect(last?.action).toBeUndefined()
    expect(last?.actorId).toBe('u1')
  })

  it('exports the applied filters as CSV without paging', async () => {
    const f = stub()
    const w = mount(AuditLog, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('[data-test="audit-export"]').trigger('click')
    await flushPromises()
    expect(f.mock.calls.map((c) => c[0])).toContain('/api/admin/audit.csv')
    await w.get('#audit-action').setValue('links.revoke')
    await w.get('#audit-filters').trigger('submit')
    await flushPromises()
    await w.get('[data-test="audit-export"]').trigger('click')
    await flushPromises()
    expect(f.mock.calls.map((c) => c[0])).toContain('/api/admin/audit.csv?action=links.revoke')
    expect(clicks).toHaveLength(2)
    expect(clicks[0]?.download).toBe('audit.csv')
  })
})
