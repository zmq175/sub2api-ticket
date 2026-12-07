import { BulkBody, CannedBody, PresenceBody, TagsBody } from '@sub2api-ticket/shared'
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { resetAttachmentConfigCache } from '../src/attachments'
import { auth } from '../src/auth'
import { fillCanned } from '../src/canned'
import PresenceBanner from '../src/components/PresenceBanner.vue'
import ReplyBox from '../src/components/ReplyBox.vue'
import SlaBadge from '../src/components/SlaBadge.vue'
import { i18n } from '../src/i18n'
import AgentQueue from '../src/pages/AgentQueue.vue'
import CannedReplies from '../src/pages/CannedReplies.vue'
import TicketDetail from '../src/pages/TicketDetail.vue'
import { resetUserContextMemo } from '../src/user-context'

const nav = vi.hoisted(() => ({ route: { path: '/agent/t/7', params: { number: '7' } } }))
vi.mock('vue-router', () => ({ useRoute: () => nav.route }))

type Handler = (path: string, init: RequestInit) => unknown
const json = (body: unknown, status = 200) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
const err = (status: number, code: string) => ({ __status: status, error: { code, message: code } })

/** fetch stub: the handler returns a body, or `err(...)` for an error response. */
function stub(handler: Handler) {
  const f = vi.fn().mockImplementation(async (path: string, init: RequestInit = {}) => {
    const body = handler(path, init) as { __status?: number } | undefined
    if (body && typeof body === 'object' && '__status' in body) {
      const { __status, ...rest } = body
      return json(rest, __status)
    }
    return json(body)
  })
  vi.stubGlobal('fetch', f)
  return f
}
const calls = (f: ReturnType<typeof vi.fn>, method: string, path: string | RegExp) =>
  f.mock.calls.filter(
    (c) =>
      ((c[1] as RequestInit | undefined)?.method ?? 'GET') === method &&
      (typeof path === 'string' ? c[0] === path : path.test(c[0] as string)),
  )
const bodyOf = (c: unknown[] | undefined) =>
  JSON.parse((c?.[1] as RequestInit | undefined)?.body as string)

const NOW = 1_800_000_000_000
const ticket = (over: Record<string, unknown> = {}) => ({
  id: 't7',
  number: 7,
  numberLabel: '#000007',
  subject: 'Cannot log in',
  categoryId: 'c',
  priority: 'normal',
  status: 'open',
  requester: {
    id: 'u1',
    email: 'u@x.com',
    username: 'alice',
    sub2apiUserId: 42,
    ticketCount: 5,
    openCount: 2,
  },
  assignee: null,
  context: { model: 'gpt-x', requestId: 'req-9' },
  createdAt: 1,
  updatedAt: 1,
  lastActivityAt: 1,
  firstResponseAt: null,
  resolvedAt: null,
  closedAt: null,
  sla: {
    firstResponseDueAt: NOW + 30 * 60_000,
    resolveDueAt: NOW + 48 * 3_600_000,
    pausedAt: null,
    state: 'at_risk',
  },
  rating: null,
  tags: ['billing'],
  ...over,
})

const queueItem = (n: number, over: Record<string, unknown> = {}) =>
  ticket({ id: `t${n}`, number: n, numberLabel: `#00000${n}`, ...over })
const queue = (items: unknown[]) => ({
  items,
  total: items.length,
  page: 1,
  pageSize: 20,
  counts: { unassigned: 1, mine: 2, waiting: 0, all: 3, sla_risk: 4 },
})

const global = { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } }

beforeEach(() => {
  i18n.global.locale.value = 'zh-CN'
  auth.user = { id: 'me', email: 'me@x.com', username: 'agent-me', role: 'agent' }
  auth.role = 'agent'
  auth.scope = null
  nav.route = reactive({ path: '/agent/t/7', params: { number: '7' } })
  resetAttachmentConfigCache()
  resetUserContextMemo()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.body.innerHTML = ''
  auth.user = null
  auth.role = 'user'
})

// ------------------------------------------------------------------------------------- queue

describe('AgentQueue', () => {
  function queueApi(items = [queueItem(1), queueItem(2), queueItem(3)], bulk?: unknown) {
    return stub((path, init) => {
      if (path.startsWith('/api/agent/tickets?')) return queue(items)
      if (path === '/api/agent/tags') return { items: [{ id: 'g1', name: 'billing' }] }
      if (path === '/api/agent/assignees')
        return [{ id: 'a1', username: 'bob', email: 'b@x.com', role: 'agent' }]
      if (path === '/api/agent/tickets/bulk' && init.method === 'POST') return bulk
      return []
    })
  }

  it('the SLA risk tab requests view=sla_risk and shows its count', async () => {
    const f = queueApi()
    const w = mount(AgentQueue, { global })
    await flushPromises()
    const tab = w.get('[data-test="view-sla_risk"]')
    expect(tab.text()).toContain('4')
    await tab.trigger('click')
    await flushPromises()
    const last = calls(f, 'GET', /^\/api\/agent\/tickets\?/).at(-1)?.[0] as string
    expect(new URL(last, 'http://x').searchParams.get('view')).toBe('sla_risk')
  })

  it('filters by tag and created date range', async () => {
    const f = queueApi()
    const w = mount(AgentQueue, { global })
    await flushPromises()
    await w.get('[data-test="filter-tag"]').setValue('billing')
    await w.get('[data-test="filter-from"]').setValue('2026-12-01')
    await w.get('[data-test="filter-to"]').setValue('2026-12-02')
    await flushPromises()
    const q = new URL(calls(f, 'GET', /^\/api\/agent\/tickets\?/).at(-1)?.[0] as string, 'http://x')
      .searchParams
    expect(q.get('tag')).toBe('billing')
    expect(Number(q.get('createdFrom'))).toBe(new Date(2026, 11, 1).getTime())
    // the end date covers the whole day
    expect(Number(q.get('createdTo'))).toBe(new Date(2026, 11, 3).getTime() - 1)
  })

  it('shows SLA badges and tags in the rows', async () => {
    queueApi([queueItem(1, { sla: { ...ticket().sla, state: 'breached' }, tags: ['vip'] })])
    const w = mount(AgentQueue, { global })
    await flushPromises()
    expect(w.get('[data-test="sla-badge"]').attributes('data-state')).toBe('breached')
    expect(w.get('[data-test="row-tag"]').text()).toBe('vip')
  })

  it('bulk assigns three selected tickets and lists per-row failures', async () => {
    const f = queueApi(undefined, {
      results: [
        { number: 1, ok: true },
        { number: 2, ok: false, code: 'TICKET_CLOSED' },
        { number: 3, ok: true },
      ],
    })
    const w = mount(AgentQueue, { global })
    await flushPromises()
    expect(w.find('[data-test="bulk-bar"]').exists()).toBe(false)
    for (const box of w.findAll('[data-test="select-row"]')) await box.setValue(true)
    expect(w.get('[data-test="bulk-bar"]').text()).toContain('3')
    await w.get('[data-test="bulk-kind"]').setValue('assign')
    await w.get('[data-test="bulk-assignee"]').setValue('a1')
    await w.get('[data-test="bulk-apply"]').trigger('click')
    await flushPromises()
    const post = calls(f, 'POST', '/api/agent/tickets/bulk')
    expect(post).toHaveLength(1)
    const body = bodyOf(post[0])
    expect(BulkBody.safeParse(body).success).toBe(true)
    expect(body).toEqual({ numbers: [1, 2, 3], action: { assigneeId: 'a1' } })
    const failures = w.findAll('[data-test="bulk-failure"]')
    expect(failures).toHaveLength(1)
    expect(failures[0]?.text()).toContain('#2')
    expect(failures[0]?.text()).toContain(String(i18n.global.t('errors.TICKET_CLOSED')))
    // the list reloads; only the failed ticket stays selected
    expect(calls(f, 'GET', /^\/api\/agent\/tickets\?/).length).toBeGreaterThan(1)
    expect(w.get('[data-test="bulk-bar"]').text()).toContain('1')
  })

  it('bulk "unassign", status and tag actions build the right action', async () => {
    const f = queueApi(undefined, { results: [{ number: 1, ok: true }] })
    const w = mount(AgentQueue, { global })
    await flushPromises()
    await w.findAll('[data-test="select-row"]')[0]?.setValue(true)
    const apply = async () => {
      await w.get('[data-test="bulk-apply"]').trigger('click')
      await flushPromises()
      await w.findAll('[data-test="select-row"]')[0]?.setValue(true)
      return bodyOf(calls(f, 'POST', '/api/agent/tickets/bulk').at(-1)).action
    }
    await w.get('[data-test="bulk-kind"]').setValue('assign')
    await w.get('[data-test="bulk-assignee"]').setValue('__unassign__')
    expect(await apply()).toEqual({ assigneeId: null })
    await w.get('[data-test="bulk-kind"]').setValue('status')
    await w.get('[data-test="bulk-status"]').setValue('resolved')
    expect(await apply()).toEqual({ status: 'resolved' })
    await w.get('[data-test="bulk-kind"]').setValue('addTag')
    await w.get('[data-test="bulk-tag"]').setValue('  vip ')
    expect(await apply()).toEqual({ addTags: ['vip'] })
    await w.get('[data-test="bulk-kind"]').setValue('removeTag')
    await w.get('[data-test="bulk-tag"]').setValue('billing')
    expect(await apply()).toEqual({ removeTags: ['billing'] })
  })

  it('nothing is applied until an action (and an assignee) is chosen', async () => {
    const f = queueApi(undefined, { results: [{ number: 1, ok: true }] })
    const w = mount(AgentQueue, { global })
    await flushPromises()
    await w.findAll('[data-test="select-row"]')[0]?.setValue(true)
    const apply = () => w.get('[data-test="bulk-apply"]')
    expect((w.get('[data-test="bulk-kind"]').element as HTMLSelectElement).value).toBe('')
    expect(apply().attributes('disabled')).toBeDefined()
    await apply().trigger('click')
    await w.get('[data-test="bulk-kind"]').setValue('assign')
    expect((w.get('[data-test="bulk-assignee"]').element as HTMLSelectElement).value).toBe('')
    expect(apply().attributes('disabled')).toBeDefined()
    await apply().trigger('click')
    await flushPromises()
    expect(calls(f, 'POST', '/api/agent/tickets/bulk')).toHaveLength(0)
  })

  it('bulk tag names follow the 32-character rule', async () => {
    const f = queueApi(undefined, { results: [{ number: 1, ok: true }] })
    const w = mount(AgentQueue, { global })
    await flushPromises()
    await w.findAll('[data-test="select-row"]')[0]?.setValue(true)
    await w.get('[data-test="bulk-kind"]').setValue('addTag')
    expect(w.get('[data-test="bulk-tag"]').attributes('maxlength')).toBe('32')
    await w.get('[data-test="bulk-tag"]').setValue('x'.repeat(33))
    await w.get('[data-test="bulk-apply"]').trigger('click')
    await flushPromises()
    expect(calls(f, 'POST', '/api/agent/tickets/bulk')).toHaveLength(0)
    expect(w.get('[data-test="bulk-bar"]').text()).toContain(
      String(i18n.global.t('errors.TAG_INVALID')),
    )
  })

  it('allows at most 20 selected tickets', async () => {
    const items = Array.from({ length: 21 }, (_, i) => queueItem(i + 1))
    queueApi(items)
    const w = mount(AgentQueue, { global })
    await flushPromises()
    const boxes = w.findAll('[data-test="select-row"]')
    for (const box of boxes.slice(0, 20)) await box.setValue(true)
    expect((boxes[20]?.element as HTMLInputElement | undefined)?.disabled).toBe(true)
    expect(w.get('[data-test="bulk-bar"]').text()).toContain('20')
    expect(w.find('[data-test="bulk-limit"]').exists()).toBe(true)
    // select-page picks the first 20 only
    await w.get('[data-test="select-page"]').setValue(false)
    expect(w.find('[data-test="bulk-bar"]').exists()).toBe(false)
    await w.get('[data-test="select-page"]').setValue(true)
    expect(
      w.findAll('[data-test="select-row"]').filter((b) => (b.element as HTMLInputElement).checked),
    ).toHaveLength(20)
  })
})

// ------------------------------------------------------------------------------------ detail

function detailApi(over: { ticket?: Record<string, unknown>; handler?: Handler } = {}) {
  return stub((path, init) => {
    const extra = over.handler?.(path, init)
    if (extra !== undefined) return extra
    if (path === '/api/agent/tickets/7') return { ticket: ticket(over.ticket), messages: [] }
    if (path === '/api/agent/assignees') return []
    if (path === '/api/agent/tags') return { items: [{ id: 'g1', name: 'billing' }] }
    if (path === '/api/agent/tickets/7/presence')
      return init.method === 'DELETE' ? undefined : { others: [] }
    if (path === '/api/attachments/config')
      return { maxBytes: 1000, maxPerMessage: 6, clientCompression: true, mimeTypes: ['image/png'] }
    if (path === '/api/agent/canned') return { items: [] }
    return []
  })
}

describe('TicketDetail staff sidebar', () => {
  it('shows the requester and the related info', async () => {
    detailApi()
    const w = mount(TicketDetail, { global })
    await flushPromises()
    const panel = w.get('[data-test="requester-panel"]')
    expect(panel.text()).toContain('alice')
    expect(panel.text()).toContain('u@x.com')
    expect(panel.text()).toContain('42')
    expect(panel.text()).toContain('5')
    expect(panel.text()).toContain('2')
    expect(panel.text()).toContain('gpt-x')
    expect(panel.text()).toContain('req-9')
    w.unmount()
  })

  it('counts the SLA down every minute, colored by sla.state', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(NOW)
    detailApi()
    const w = mount(TicketDetail, { global })
    await flushPromises()
    const cd = w.get('[data-test="sla-countdown"]')
    expect(cd.attributes('data-state')).toBe('at_risk')
    expect(cd.text()).toContain('30 分钟')
    expect(cd.text()).toContain(String(i18n.global.t('slaBadge.target.first_response')))
    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(w.get('[data-test="sla-countdown"]').text()).toContain('29 分钟')
    w.unmount()
  })

  it.each([
    ['ok', 'green'],
    ['at_risk', 'amber'],
    ['breached', 'red'],
    ['paused', 'gray'],
    ['met', 'green'],
    ['none', 'gray'],
  ] as const)('SlaBadge %s uses the %s tone', (state, tone) => {
    const w = mount(SlaBadge, {
      props: { sla: { firstResponseDueAt: null, resolveDueAt: null, pausedAt: null, state } },
      global,
    })
    const badge = w.get('[data-test="sla-badge"]')
    expect(badge.attributes('data-state')).toBe(state)
    expect(badge.classes().some((c) => c.includes(tone))).toBe(true)
    expect(badge.text()).toBe(String(i18n.global.t(`slaBadge.state.${state}`)))
  })

  it('paused: the first-response countdown keeps running until the first response', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const sla = {
      firstResponseDueAt: NOW + 20 * 60_000,
      resolveDueAt: NOW + 60 * 60_000,
      pausedAt: NOW - 1,
      state: 'paused' as const,
    }
    let w = mount(SlaBadge, { props: { sla, firstResponseAt: null, countdown: true }, global })
    expect(w.text()).toContain(String(i18n.global.t('slaBadge.target.first_response')))
    expect(w.text()).toContain('20 分钟')
    expect(w.find('[data-test="sla-paused"]').exists()).toBe(true)
    w.unmount()
    // after the first response only the (paused) resolution clock is left: no countdown
    w = mount(SlaBadge, { props: { sla, firstResponseAt: NOW - 5, countdown: true }, global })
    expect(w.text()).not.toContain('分钟')
    expect(w.text()).not.toContain(String(i18n.global.t('slaBadge.target.first_response')))
    expect(w.find('[data-test="sla-paused"]').exists()).toBe(true)
    w.unmount()
  })

  it('shows overdue time once the deadline passed', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const w = mount(SlaBadge, {
      props: {
        sla: {
          firstResponseDueAt: null,
          resolveDueAt: NOW - 90 * 60_000,
          pausedAt: null,
          state: 'breached',
        },
        firstResponseAt: 1,
        countdown: true,
      },
      global,
    })
    expect(w.text()).toContain(
      String(i18n.global.t('slaBadge.overdue', { time: '1 小时 30 分钟' })),
    )
  })

  it('edits tags with PUT .../tags', async () => {
    const f = detailApi({
      handler: (path, init) =>
        path === '/api/agent/tickets/7/tags' && init.method === 'PUT'
          ? { tags: JSON.parse(init.body as string).tags }
          : undefined,
    })
    const w = mount(TicketDetail, { global })
    await flushPromises()
    expect(w.findAll('[data-test="tag-chip"]').map((c) => c.text())).toEqual(['billing'])
    const input = w.get('[data-test="tag-input"]')
    await input.setValue('  Refund ')
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    let put = calls(f, 'PUT', '/api/agent/tickets/7/tags')
    expect(put).toHaveLength(1)
    expect(TagsBody.safeParse(bodyOf(put[0])).success).toBe(true)
    expect(bodyOf(put[0])).toEqual({ tags: ['billing', 'Refund'] })
    expect(
      w.findAll('[data-test="tag-chip"]').map((c) => c.text().replace('×', '').trim()),
    ).toEqual(['billing', 'Refund'])
    // duplicate (case-insensitive) is ignored without a request
    await input.setValue('BILLING')
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(calls(f, 'PUT', '/api/agent/tickets/7/tags')).toHaveLength(1)
    // a name longer than 32 characters is refused locally
    await input.setValue('x'.repeat(33))
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(calls(f, 'PUT', '/api/agent/tickets/7/tags')).toHaveLength(1)
    expect(w.text()).toContain(String(i18n.global.t('errors.TAG_INVALID')))
    await w.findAll('[data-test="tag-remove"]')[0]?.trigger('click')
    await flushPromises()
    put = calls(f, 'PUT', '/api/agent/tickets/7/tags')
    expect(bodyOf(put.at(-1))).toEqual({ tags: ['Refund'] })
    w.unmount()
  })

  it('a closed ticket shows its tags read-only', async () => {
    const f = detailApi({ ticket: { status: 'closed', tags: ['billing', 'vip'] } })
    const w = mount(TicketDetail, { global })
    await flushPromises()
    expect(w.findAll('[data-test="tag-chip"]').map((c) => c.text())).toEqual(['billing', 'vip'])
    expect(w.find('[data-test="tag-input"]').exists()).toBe(false)
    expect(w.find('[data-test="tag-remove"]').exists()).toBe(false)
    expect(calls(f, 'GET', '/api/agent/tags')).toHaveLength(0)
    w.unmount()
  })

  it('refuses an 11th tag locally', async () => {
    const f = detailApi({ ticket: { tags: Array.from({ length: 10 }, (_, i) => `t${i}`) } })
    const w = mount(TicketDetail, { global })
    await flushPromises()
    await w.get('[data-test="tag-input"]').setValue('one-more')
    await w.get('[data-test="tag-input"]').trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(calls(f, 'PUT', '/api/agent/tickets/7/tags')).toHaveLength(0)
    expect(w.text()).toContain(String(i18n.global.t('errors.TOO_MANY_TAGS')))
    w.unmount()
  })

  it('user context: shows fields, hides the button on 409', async () => {
    let enabled = true
    const f = detailApi({
      handler: (path) =>
        path === '/api/agent/tickets/7/requester-context'
          ? enabled
            ? { fields: [{ key: 'balance', label: 'Balance', value: '$12.00' }], fetchedAt: NOW }
            : err(409, 'USER_CONTEXT_DISABLED')
          : undefined,
    })
    let w = mount(TicketDetail, { global })
    await flushPromises()
    await w.get('[data-test="user-context"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="context-field"]').text()).toContain('Balance')
    expect(w.get('[data-test="context-field"]').text()).toContain('$12.00')
    w.unmount()

    enabled = false
    w = mount(TicketDetail, { global })
    await flushPromises()
    await w.get('[data-test="user-context"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="user-context"]').exists()).toBe(false)
    expect(calls(f, 'GET', '/api/agent/tickets/7/requester-context')).toHaveLength(2)
    w.unmount()
    // remembered for the session: the next ticket does not offer it again
    w = mount(TicketDetail, { global })
    await flushPromises()
    expect(w.find('[data-test="user-context"]').exists()).toBe(false)
    w.unmount()
  })

  it('shows sub2api failures next to the button', async () => {
    detailApi({
      handler: (path) =>
        path === '/api/agent/tickets/7/requester-context'
          ? err(502, 'SUB2API_UNAVAILABLE')
          : undefined,
    })
    const w = mount(TicketDetail, { global })
    await flushPromises()
    await w.get('[data-test="user-context"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="requester-panel"]').text()).toContain(
      String(i18n.global.t('errors.SUB2API_UNAVAILABLE')),
    )
    expect(w.find('[data-test="user-context"]').exists()).toBe(true)
    w.unmount()
  })
})

describe('presence', () => {
  it('polls every 15 s, shows other agents, deletes on unmount and stops polling', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let others: unknown[] = []
    const f = detailApi({
      handler: (path, init) =>
        path === '/api/agent/tickets/7/presence' && init.method === 'POST' ? { others } : undefined,
    })
    const w = mount(TicketDetail, { global })
    await flushPromises()
    const posts = () => calls(f, 'POST', '/api/agent/tickets/7/presence')
    expect(posts()).toHaveLength(1)
    expect(PresenceBody.safeParse(bodyOf(posts()[0])).success).toBe(true)
    expect(bodyOf(posts()[0])).toEqual({ mode: 'viewing' })
    expect(w.find('[data-test="presence"]').exists()).toBe(false)

    others = [{ userId: 'b', name: 'Bob', mode: 'replying', since: 1 }]
    vi.advanceTimersByTime(15_000)
    await flushPromises()
    expect(posts()).toHaveLength(2)
    const banner = w.get('[data-test="presence"]')
    expect(banner.text()).toContain('Bob')
    expect(banner.text()).toContain(String(i18n.global.t('presence.replying')))

    // typing a reply reports "replying" right away
    await w.get('textarea').setValue('hello')
    await flushPromises()
    expect(bodyOf(posts().at(-1))).toEqual({ mode: 'replying' })
    const before = posts().length

    w.unmount()
    await flushPromises()
    expect(calls(f, 'DELETE', '/api/agent/tickets/7/presence')).toHaveLength(1)
    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(posts()).toHaveLength(before)
  })

  describe('in a hidden tab', () => {
    let visibility: DocumentVisibilityState = 'visible'
    const setVisibility = (v: DocumentVisibilityState) => {
      visibility = v
      document.dispatchEvent(new Event('visibilitychange'))
    }
    beforeEach(() => {
      visibility = 'visible'
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => visibility,
      })
    })
    afterEach(() => {
      // Back to the prototype getter.
      delete (document as { visibilityState?: unknown }).visibilityState
    })
    const presenceApi = () =>
      stub((path, init) =>
        path === '/api/agent/tickets/7/presence' && init.method === 'POST'
          ? { others: [] }
          : undefined,
      )
    const mountBanner = () =>
      mount(PresenceBanner, { props: { ticketNumber: 7, mode: 'viewing' as const }, global })

    it('stops reporting and clears the mark when hidden, reports at once when visible again', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      const f = presenceApi()
      const posts = () => calls(f, 'POST', '/api/agent/tickets/7/presence')
      const deletes = () => calls(f, 'DELETE', '/api/agent/tickets/7/presence')
      const w = mountBanner()
      await flushPromises()
      expect(posts()).toHaveLength(1)

      setVisibility('hidden')
      await flushPromises()
      expect(deletes()).toHaveLength(1)
      expect(deletes()[0]?.[1]).toMatchObject({ keepalive: true })
      vi.advanceTimersByTime(60_000)
      await flushPromises()
      expect(posts()).toHaveLength(1)

      setVisibility('visible')
      await flushPromises()
      expect(posts()).toHaveLength(2)
      // Polling resumes on the 15 s contract, counted from the resume.
      vi.advanceTimersByTime(14_999)
      await flushPromises()
      expect(posts()).toHaveLength(2)
      vi.advanceTimersByTime(1)
      await flushPromises()
      expect(posts()).toHaveLength(3)

      w.unmount()
      await flushPromises()
      expect(deletes()).toHaveLength(2)
      // The listener is gone: visibility changes after unmount send nothing.
      setVisibility('hidden')
      setVisibility('visible')
      vi.advanceTimersByTime(60_000)
      await flushPromises()
      expect(posts()).toHaveLength(3)
      expect(deletes()).toHaveLength(2)
    })

    it('does not report while mounted in a hidden tab', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      visibility = 'hidden'
      const f = presenceApi()
      const posts = () => calls(f, 'POST', '/api/agent/tickets/7/presence')
      const w = mountBanner()
      await flushPromises()
      vi.advanceTimersByTime(45_000)
      await flushPromises()
      expect(posts()).toHaveLength(0)
      await w.setProps({ mode: 'replying' })
      await flushPromises()
      expect(posts()).toHaveLength(0)

      setVisibility('visible')
      await flushPromises()
      expect(posts()).toHaveLength(1)
      expect(bodyOf(posts()[0])).toEqual({ mode: 'replying' })
      w.unmount()
    })
  })

  it('is not used by link sessions or on the user side', async () => {
    auth.scope = { ticketNumber: 7 }
    const f = detailApi()
    const w = mount(TicketDetail, { global })
    await flushPromises()
    expect(calls(f, 'POST', '/api/agent/tickets/7/presence')).toHaveLength(0)
    expect(w.find('[data-test="requester-panel"]').exists()).toBe(false)
    expect(w.find('[data-test="canned-open"]').exists()).toBe(false)
    w.unmount()
  })
})

// ------------------------------------------------------------------------------------ canned

const canned = [
  {
    id: 'c1',
    title: 'Greeting',
    body: 'Hi {{user.name}} ({{ user.email }}), about {{ticket.number}} "{{ticket.subject}}". — {{agent.name}} {{other.var}}',
    shared: true,
    ownerId: null,
    updatedAt: 1,
  },
  { id: 'c2', title: 'Mine', body: 'Thanks!', shared: false, ownerId: 'me', updatedAt: 2 },
]

describe('canned replies', () => {
  it('fillCanned replaces the five variables and leaves others', () => {
    expect(
      fillCanned(canned[0]?.body ?? '', {
        'user.name': 'alice',
        'user.email': 'u@x.com',
        'ticket.number': '#000007',
        'ticket.subject': 'S',
        'agent.name': 'me',
      }),
    ).toBe('Hi alice (u@x.com), about #000007 "S". — me {{other.var}}')
  })

  it('inserts the chosen reply at the cursor with variables filled', async () => {
    detailApi({ handler: (path) => (path === '/api/agent/canned' ? { items: canned } : undefined) })
    const w = mount(TicketDetail, { global, attachTo: document.body })
    await flushPromises()
    const ta = w.get('textarea')
    await ta.setValue('Hello  world')
    const el = ta.element as HTMLTextAreaElement
    el.setSelectionRange(6, 6)
    await w.get('[data-test="canned-open"]').trigger('click')
    await flushPromises()
    const items = w.findAll('[data-test="canned-item"]')
    expect(items.map((i) => i.text())).toEqual([
      expect.stringContaining('Greeting'),
      expect.stringContaining('Mine'),
    ])
    await items[0]?.trigger('click')
    await flushPromises()
    expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe(
      'Hello Hi alice (u@x.com), about #000007 "Cannot log in". — agent-me {{other.var}} world',
    )
    expect(w.find('[data-test="canned-item"]').exists()).toBe(false)
    w.unmount()
  })

  it('filters the picker by title and text', async () => {
    stub((path) => (path === '/api/agent/canned' ? { items: canned } : undefined))
    const w = mount(ReplyBox, {
      props: {
        staff: true,
        busy: false,
        cannedValues: {
          'user.name': 'a',
          'user.email': 'b',
          'ticket.number': '#1',
          'ticket.subject': 's',
          'agent.name': 'm',
        },
      },
      global,
    })
    await w.get('[data-test="canned-open"]').trigger('click')
    await flushPromises()
    await w.get('[data-test="canned-search"]').setValue('min')
    expect(w.findAll('[data-test="canned-item"]').map((i) => i.text())).toEqual([
      expect.stringContaining('Mine'),
    ])
  })

  it('management page: agents edit their own, only admins edit shared', async () => {
    const f = stub((path, init) => {
      if (path === '/api/agent/canned' && init.method === 'POST')
        return { id: 'c3', ...JSON.parse(init.body as string), ownerId: 'me', updatedAt: 3 }
      if (path === '/api/agent/canned') return { items: canned }
      if (path === '/api/agent/canned/c2' && init.method === 'PATCH')
        return { ...canned[1], ...JSON.parse(init.body as string) }
      if (path === '/api/agent/canned/c2' && init.method === 'DELETE') return undefined
      return undefined
    })
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    )
    let w = mount(CannedReplies, { global })
    await flushPromises()
    const rows = w.findAll('[data-test="canned-row"]')
    expect(rows).toHaveLength(2)
    const shared = rows.find((r) => r.text().includes('Greeting'))
    const mine = rows.find((r) => r.text().includes('Mine'))
    expect(shared?.find('[data-test="canned-edit"]').exists()).toBe(false)
    expect(shared?.find('[data-test="canned-delete"]').exists()).toBe(false)
    expect(mine?.find('[data-test="canned-edit"]').exists()).toBe(true)
    // agents cannot create shared replies
    expect(w.find('[data-test="canned-shared"]').exists()).toBe(false)

    await w.get('[data-test="canned-title"]').setValue('New one')
    await w.get('[data-test="canned-body"]').setValue('Body {{user.name}}')
    await w.get('[data-test="canned-save"]').trigger('submit')
    await flushPromises()
    const post = calls(f, 'POST', '/api/agent/canned')
    expect(CannedBody.safeParse(bodyOf(post[0])).success).toBe(true)
    expect(bodyOf(post[0])).toEqual({ title: 'New one', body: 'Body {{user.name}}', shared: false })

    await mine?.get('[data-test="canned-edit"]').trigger('click')
    await w.get('[data-test="canned-title"]').setValue('Mine v2')
    await w.get('[data-test="canned-save"]').trigger('submit')
    await flushPromises()
    expect(bodyOf(calls(f, 'PATCH', '/api/agent/canned/c2')[0])).toEqual({
      title: 'Mine v2',
      body: 'Thanks!',
      shared: false,
    })
    await w
      .findAll('[data-test="canned-row"]')
      .find((r) => r.text().includes('Mine'))
      ?.get('[data-test="canned-delete"]')
      .trigger('click')
    await flushPromises()
    expect(calls(f, 'DELETE', '/api/agent/canned/c2')).toHaveLength(1)
    w.unmount()

    auth.role = 'admin'
    w = mount(CannedReplies, { global })
    await flushPromises()
    const adminShared = w
      .findAll('[data-test="canned-row"]')
      .find((r) => r.text().includes('Greeting'))
    expect(adminShared?.find('[data-test="canned-edit"]').exists()).toBe(true)
    expect(w.find('[data-test="canned-shared"]').exists()).toBe(true)
    w.unmount()
  })

  it('management page shows server errors (403 FORBIDDEN)', async () => {
    stub((path, init) => {
      if (path === '/api/agent/canned' && init.method === 'POST') return err(403, 'FORBIDDEN')
      if (path === '/api/agent/canned') return { items: [] }
      return undefined
    })
    const w = mount(CannedReplies, { global })
    await flushPromises()
    await w.get('[data-test="canned-title"]').setValue('x')
    await w.get('[data-test="canned-body"]').setValue('y')
    await w.get('[data-test="canned-save"]').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain(String(i18n.global.t('errors.FORBIDDEN')))
  })
})
