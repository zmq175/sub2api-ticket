import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { resetAttachmentConfigCache } from '../src/attachments'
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
