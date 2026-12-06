import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../src/i18n'
import TicketDetail from '../src/pages/TicketDetail.vue'
import { ui } from '../src/ui'

vi.mock('vue-router', () => ({ useRoute: () => ({ path: '/t/1', params: { number: '1' } }) }))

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

afterEach(() => vi.unstubAllGlobals())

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
