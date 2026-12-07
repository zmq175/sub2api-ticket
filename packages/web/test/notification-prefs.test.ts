import { enableAutoUnmount, flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { resetAttachmentConfigCache } from '../src/attachments'
import { auth } from '../src/auth'
import { i18n } from '../src/i18n'
import NotificationPrefs from '../src/pages/NotificationPrefs.vue'
import TicketDetail from '../src/pages/TicketDetail.vue'
import Unsubscribe from '../src/pages/Unsubscribe.vue'
import { ui } from '../src/ui'

const nav = vi.hoisted(() => ({
  route: { path: '/t/1', params: { number: '1' }, query: {} } as never,
}))
vi.mock('vue-router', () => ({ useRoute: () => nav.route }))

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const bodyOf = (c: unknown[]) => JSON.parse((c[1] as RequestInit).body as string)

afterEach(() => {
  vi.unstubAllGlobals()
  auth.user = null
  auth.role = 'user'
  auth.scope = null
})
// Runs before the afterEach above (hooks stack): staff pages clear their presence on unmount.
enableAutoUnmount(afterEach)

describe('NotificationPrefs', () => {
  it('prefs toggles persist', async () => {
    const f = vi
      .fn()
      .mockImplementation(async (_p: string, init?: RequestInit) =>
        init?.method === 'PUT'
          ? json({ newTicket: true, assigned: false, userReply: true })
          : json({ newTicket: true, assigned: true, userReply: true }),
      )
    vi.stubGlobal('fetch', f)
    const w = mount(NotificationPrefs, { global: { plugins: [i18n] } })
    await flushPromises()
    const boxes = w.findAll('input[type="checkbox"]')
    // P4: staff also choose replies (tickets they filed) and SLA warnings, both on by default
    expect(boxes).toHaveLength(5)
    expect((w.get('#pref-slaWarning').element as HTMLInputElement).checked).toBe(true)
    await w.get('#pref-assigned').setValue(false)
    await flushPromises()
    const put = f.mock.calls.find((c) => (c[1] as RequestInit)?.method === 'PUT') as unknown[]
    expect(put[0]).toBe('/api/me/notifications')
    expect(bodyOf(put)).toEqual({
      newTicket: true,
      assigned: false,
      userReply: true,
      replies: true,
      slaWarning: true,
    })
  })

  it('shows the stored replies and slaWarning values', async () => {
    const f = vi.fn().mockImplementation(async (_p: string, init?: RequestInit) =>
      json(
        init?.method === 'PUT'
          ? JSON.parse(init.body as string)
          : {
              newTicket: true,
              assigned: true,
              userReply: true,
              replies: false,
              slaWarning: false,
            },
      ),
    )
    vi.stubGlobal('fetch', f)
    const w = mount(NotificationPrefs, { global: { plugins: [i18n] } })
    await flushPromises()
    expect((w.get('#pref-replies').element as HTMLInputElement).checked).toBe(false)
    expect((w.get('#pref-slaWarning').element as HTMLInputElement).checked).toBe(false)
    expect(w.text()).toContain(String(i18n.global.t('notifPrefs.slaWarning')))
    await w.get('#pref-slaWarning').setValue(true)
    await flushPromises()
    const put = f.mock.calls.find((c) => (c[1] as RequestInit)?.method === 'PUT') as unknown[]
    expect(bodyOf(put)).toMatchObject({ replies: false, slaWarning: true })
  })

  it('reverts the toggle when saving fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(async (_p: string, init?: RequestInit) =>
          init?.method === 'PUT'
            ? json({ error: { code: 'INTERNAL', message: 'x' } }, 500)
            : json({ newTicket: true, assigned: true, userReply: true }),
        ),
    )
    const w = mount(NotificationPrefs, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('#pref-assigned').setValue(false)
    await flushPromises()
    expect((w.get('#pref-assigned').element as HTMLInputElement).checked).toBe(true)
    expect(w.find('.error-text').exists()).toBe(true)
  })
})

describe('Unsubscribe', () => {
  beforeEach(() => {
    nav.route = { path: '/unsubscribe', params: {}, query: { t: 'tok123' } } as never
  })
  it('unsubscribe requires a click', async () => {
    const f = vi
      .fn()
      .mockImplementation(async (p: string) =>
        p === '/api/public/site'
          ? json({ siteName: 'Acme', openInSiteUrl: 'https://acme.test/' })
          : json({ ok: true, kind: 'replies' }),
      )
    vi.stubGlobal('fetch', f)
    const w = mount(Unsubscribe, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(f.mock.calls.some((c) => c[0] === '/api/unsubscribe')).toBe(false)
    await w.get('[data-test="confirm-unsubscribe"]').trigger('click')
    await flushPromises()
    const call = f.mock.calls.find((c) => c[0] === '/api/unsubscribe') as unknown[]
    expect(bodyOf(call)).toEqual({ t: 'tok123' })
    expect(w.find('[data-test="unsubscribed"]').exists()).toBe(true)
    expect(w.find('[data-test="confirm-unsubscribe"]').exists()).toBe(false)
  })

  it('names the notification kind before the click (read from the token)', async () => {
    const token = (s: string) =>
      btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
    nav.route = {
      path: '/unsubscribe',
      params: {},
      query: { t: token('0190aaaa-bbbb.slaWarning.QUJDREVGR0g') },
    } as never
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => json({ siteName: 'Acme', openInSiteUrl: '' })),
    )
    let w = mount(Unsubscribe, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.get('[data-test="unsubscribe-what"]').text()).toBe(
      String(i18n.global.t('unsubscribe.slaWarning')),
    )
    w.unmount()
    // an unreadable token falls back to the generic text
    nav.route = { path: '/unsubscribe', params: {}, query: { t: 'tok123' } } as never
    w = mount(Unsubscribe, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.get('[data-test="unsubscribe-what"]').text()).toBe(
      String(i18n.global.t('unsubscribe.generic')),
    )
    w.unmount()
  })

  it('shows the error for a bad token', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(async (p: string) =>
          p === '/api/public/site'
            ? json({ siteName: 'Acme', openInSiteUrl: 'https://acme.test/' })
            : json({ error: { code: 'LINK_INVALID', message: 'x' } }, 403),
        ),
    )
    const w = mount(Unsubscribe, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('[data-test="confirm-unsubscribe"]').trigger('click')
    await flushPromises()
    expect(w.find('.error-text').text()).toBe(i18n.global.t('errors.LINK_INVALID'))
  })
})

describe('TicketDetail email toggle and scoped view', () => {
  const ticket = {
    id: 't',
    number: 1,
    numberLabel: '#000001',
    subject: 'Help',
    categoryId: 'c',
    priority: 'normal',
    status: 'open',
    requester: { id: 'u', email: 'u@x.com', username: 'u' },
    assignee: null,
    context: null,
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
    firstResponseAt: null,
    resolvedAt: null,
    closedAt: null,
  }
  beforeEach(() => {
    resetAttachmentConfigCache()
    nav.route = reactive({ path: '/t/1', params: { number: '1' }, query: {} }) as never
  })
  function stub(replies = true) {
    const f = vi.fn().mockImplementation(async (p: string, init?: RequestInit) => {
      if (p === '/api/me/notifications')
        return json(init?.method === 'PUT' ? JSON.parse(init.body as string) : { replies })
      if (p.startsWith('/api/categories') || p === '/api/agent/assignees') return json([])
      if (p === '/api/attachments/config') return json({ error: { code: 'X', message: 'x' } }, 500)
      return json({ ticket, messages: [] })
    })
    vi.stubGlobal('fetch', f)
    return f
  }
  const opts = { global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } } }

  it('requester toggle loads and persists', async () => {
    const f = stub(true)
    const w = mount(TicketDetail, opts)
    await flushPromises()
    const box = w.get('#notify-replies')
    expect((box.element as HTMLInputElement).checked).toBe(true)
    await box.setValue(false)
    await flushPromises()
    const put = f.mock.calls.find((c) => (c[1] as RequestInit)?.method === 'PUT') as unknown[]
    expect(bodyOf(put)).toEqual({ replies: false })
  })

  it('toggle is hidden for scoped sessions and for staff', async () => {
    stub()
    auth.scope = { ticketNumber: 1 }
    let w = mount(TicketDetail, opts)
    await flushPromises()
    expect(w.find('#notify-replies').exists()).toBe(false)
    auth.scope = null
    auth.role = 'agent'
    w = mount(TicketDetail, opts)
    await flushPromises()
    expect(w.find('#notify-replies').exists()).toBe(false)
  })

  it('scoped agent view hides staff panel and internal note', async () => {
    const f = stub()
    nav.route = reactive({ path: '/agent/t/1', params: { number: '1' }, query: {} }) as never
    auth.role = 'agent'
    let w = mount(TicketDetail, opts)
    await flushPromises()
    expect(f.mock.calls.some((c) => c[0] === '/api/agent/assignees')).toBe(true)
    expect(w.text()).toContain(i18n.global.t('detail.internalNote'))
    expect(w.findComponent({ name: 'StaffPanel' }).exists()).toBe(true)
    auth.scope = { ticketNumber: 1 }
    f.mockClear()
    w = mount(TicketDetail, opts)
    await flushPromises()
    expect(w.text()).not.toContain(i18n.global.t('detail.internalNote'))
    expect(w.findComponent({ name: 'StaffPanel' }).exists()).toBe(false)
    expect(f.mock.calls.some((c) => c[0] === '/api/agent/assignees')).toBe(false)
    expect(w.find('.error-text').exists()).toBe(false)
  })

  it('scoped session still shows the category label and posts only public replies', async () => {
    const f = vi.fn().mockImplementation(async (p: string, init?: RequestInit) => {
      if (p.startsWith('/api/categories'))
        return json([{ id: 'c', nameZh: '计费', nameEn: 'Billing', sort: 1, active: true }])
      if (p === '/api/attachments/config') return json({ error: { code: 'X', message: 'x' } }, 500)
      if (init?.method === 'POST') return json({})
      return json({ ticket, messages: [] })
    })
    vi.stubGlobal('fetch', f)
    nav.route = reactive({ path: '/agent/t/1', params: { number: '1' }, query: {} }) as never
    auth.role = 'agent'
    auth.scope = { ticketNumber: 1 }
    const { categories, loadCategories } = await import('../src/categories')
    categories.value = []
    await loadCategories(true)
    const w = mount(TicketDetail, opts)
    await flushPromises()
    expect(w.text()).toContain(ui.locale === 'zh-CN' ? '计费' : 'Billing')
    await w.get('textarea').setValue('hello')
    await w.get('form').trigger('submit')
    await flushPromises()
    const post = f.mock.calls.find((c) => (c[1] as RequestInit)?.method === 'POST') as unknown[]
    expect(post[0]).toBe('/api/tickets/1/messages')
    expect(bodyOf(post).kind).toBe('public')
    expect(bodyOf(post).setStatus).toBeUndefined()
  })
})
