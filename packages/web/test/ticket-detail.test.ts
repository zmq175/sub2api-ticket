import { enableAutoUnmount, flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { resetAttachmentConfigCache } from '../src/attachments'
import { auth } from '../src/auth'
import MessageTimeline from '../src/components/MessageTimeline.vue'
import { i18n } from '../src/i18n'
import TicketDetail from '../src/pages/TicketDetail.vue'
import { ui } from '../src/ui'

const nav = vi.hoisted(() => ({ route: { path: '/t/1', params: { number: '1' } } }))
vi.mock('vue-router', () => ({ useRoute: () => nav.route }))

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
  context: {
    apiKeyName: 'key-1',
    group: 'g',
    model: 'm',
    requestId: 'req-1',
    occurredAt: 1_700_000_000_000,
  },
  createdAt: 1,
  updatedAt: 1,
  lastActivityAt: 1,
  firstResponseAt: null,
  resolvedAt: null,
  closedAt: null,
}

beforeEach(() => {
  nav.route = reactive({ path: '/t/1', params: { number: '1' } })
  resetAttachmentConfigCache()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
// Runs before the afterEach above (hooks stack): staff pages clear their presence on unmount.
enableAutoUnmount(afterEach)

function stubApi() {
  const f = vi.fn().mockImplementation(async (path: string) => {
    const body = path.startsWith('/api/categories')
      ? []
      : path === '/api/attachments/config'
        ? { maxBytes: 1000, maxPerMessage: 6, clientCompression: true, mimeTypes: ['image/png'] }
        : { ticket, messages: [] }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  vi.stubGlobal('fetch', f)
  return f
}
const ticketLoads = (f: ReturnType<typeof vi.fn>) =>
  f.mock.calls.filter((c) => /^\/api\/tickets\/\d+$/.test(c[0] as string)).length

describe('TicketDetail signed url refresh', () => {
  it('refreshes at most once per 5 minutes, and again after navigating', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_800_000_000_000)
    const f = stubApi()
    const w = mount(TicketDetail, {
      global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } },
    })
    await flushPromises()
    expect(ticketLoads(f)).toBe(1)
    const expire = async () => {
      w.findComponent(MessageTimeline).vm.$emit('expired')
      await flushPromises()
    }
    await expire()
    expect(ticketLoads(f)).toBe(2)
    await expire()
    vi.setSystemTime(1_800_000_000_000 + 4 * 60_000)
    await expire()
    expect(ticketLoads(f)).toBe(2)
    vi.setSystemTime(1_800_000_000_000 + 5 * 60_000)
    await expire()
    expect(ticketLoads(f)).toBe(3)
    await expire()
    expect(ticketLoads(f)).toBe(3)
    // another ticket: the first expiry there refreshes right away
    nav.route.params.number = '2'
    await flushPromises()
    expect(ticketLoads(f)).toBe(4)
    await expire()
    expect(ticketLoads(f)).toBe(5)
    w.unmount()
  })
})

describe('TicketDetail context', () => {
  it.each([
    ['zh-CN', ['API 密钥名称', '分组', '模型', '请求 ID', '发生时间']],
    ['en', ['API key name', 'Group', 'Model', 'Request ID', 'Occurred at']],
  ] as const)('labels context fields in %s', async (locale, labels) => {
    ui.locale = locale
    i18n.global.locale.value = locale
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (path: string) => {
        const body = path.startsWith('/api/categories')
          ? []
          : path === '/api/attachments/config'
            ? {
                maxBytes: 1000,
                maxPerMessage: 6,
                clientCompression: true,
                mimeTypes: ['image/png'],
              }
            : { ticket, messages: [] }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }),
    )
    const w = mount(TicketDetail, {
      global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } },
    })
    await flushPromises()
    const dts = w.findAll('dt').map((d) => d.text())
    expect(dts).toEqual(labels)
    expect(dts).not.toContain('apiKeyName')
  })
})

describe('TicketDetail in a link (scoped) session', () => {
  // The server's scoped-session whitelist (contracts: "受限会话只能访问以下接口").
  const WHITELIST: [string, RegExp][] = [
    ['GET', /^\/api\/me$/],
    ['GET', /^\/api\/tickets\/1$/],
    ['GET', /^\/api\/agent\/tickets\/1$/],
    ['POST', /^\/api\/tickets\/1\/messages$/],
    ['GET', /^\/api\/attachments\/config$/],
    ['POST', /^\/api\/attachments$/],
    ['DELETE', /^\/api\/attachments\/[^/]+$/],
    ['GET', /^\/api\/categories$/],
  ]
  const onWhitelist = (method: string, path: string) =>
    WHITELIST.some(([m, re]) => m === method && re.test(path))
  const calls = (f: ReturnType<typeof vi.fn>) =>
    f.mock.calls.map((c) => [String((c[1] as RequestInit | undefined)?.method ?? 'GET'), c[0]])

  afterEach(() => {
    auth.user = null
    auth.role = 'user'
    auth.scope = null
  })

  function mountAs(role: 'user' | 'agent', scoped: boolean, path: string) {
    nav.route = reactive({ path, params: { number: '1' } })
    auth.user = { id: 'u', email: 'u@x.com', username: 'u', role } as never
    auth.role = role
    auth.scope = scoped ? { ticketNumber: 1 } : null
    const f = stubApi()
    const w = mount(TicketDetail, {
      global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } },
    })
    return { f, w }
  }

  it('an ordinary requester session offers "close ticket"', async () => {
    i18n.global.locale.value = 'en'
    const { w } = mountAs('user', false, '/t/1')
    await flushPromises()
    expect(w.find('[data-test="close-ticket"]').exists()).toBe(true)
  })

  it.each([
    ['user', '/t/1'],
    ['agent', '/agent/t/1'],
  ] as const)('a scoped %s sees no action outside the link whitelist', async (role, path) => {
    i18n.global.locale.value = 'en'
    const { f, w } = mountAs(role, true, path)
    await flushPromises()
    expect(w.text()).toContain('Help')
    // Close is not on the whitelist (it would answer 403 SCOPE_RESTRICTED).
    expect(w.find('[data-test="close-ticket"]').exists()).toBe(false)
    expect(w.text()).not.toContain(i18n.global.t('detail.closeTicket'))
    // Staff-only controls (internal note, status change, staff panel) are not offered either.
    expect(w.text()).not.toContain(i18n.global.t('detail.internalNote'))
    expect(w.find('select').exists()).toBe(false)
    expect(w.find('#notify-replies').exists()).toBe(false)
    // Reply through the box: every request the page made is on the whitelist.
    await w.find('textarea').setValue('thanks')
    await w.find('form').trigger('submit')
    await flushPromises()
    const made = calls(f)
    expect(made).toContainEqual(['POST', '/api/tickets/1/messages'])
    for (const [method, url] of made) {
      expect(onWhitelist(method, url), `${method} ${url}`).toBe(true)
    }
  })
})
