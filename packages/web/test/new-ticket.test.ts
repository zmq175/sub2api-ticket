import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAttachmentConfigCache } from '../src/attachments'
import { auth } from '../src/auth'
import { categories, loadCategories } from '../src/categories'
import AttachmentComposer from '../src/components/AttachmentComposer.vue'
import { i18n } from '../src/i18n'
import NewTicket from '../src/pages/NewTicket.vue'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ path: '/new', params: {}, query: {} }),
}))

function stubCategories(list: unknown[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(
      async (path: string) =>
        new Response(
          JSON.stringify(
            path === '/api/attachments/config'
              ? {
                  maxBytes: 1000,
                  maxPerMessage: 6,
                  clientCompression: true,
                  mimeTypes: ['image/png'],
                }
              : list,
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ),
  )
}

async function render() {
  const w = mount(NewTicket, { global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } } })
  await flushPromises()
  return w
}

beforeEach(async () => {
  i18n.global.locale.value = 'zh-CN'
  auth.role = 'user'
  categories.value = []
  resetAttachmentConfigCache()
})
afterEach(() => vi.unstubAllGlobals())

describe('NewTicket', () => {
  it('shows an empty state instead of the form when there are no categories', async () => {
    stubCategories([])
    await loadCategories(true)
    const w = await render()
    expect(w.find('[data-test="no-categories"]').text()).toContain('暂无可选分类，请联系管理员')
    expect(w.find('form').exists()).toBe(false)
    expect(w.findAllComponents(RouterLinkStub).map((l) => l.props('to'))).not.toContain(
      '/admin/categories',
    )
  })

  it('links admins to category management from the empty state', async () => {
    auth.role = 'admin'
    stubCategories([])
    await loadCategories(true)
    const w = await render()
    const links = w.findAllComponents(RouterLinkStub).map((l) => l.props('to'))
    expect(links).toContain('/admin/categories')
  })

  it('shows the form when categories exist', async () => {
    stubCategories([{ id: 'c1', nameZh: '一般问题', nameEn: 'General', sort: 0, active: true }])
    await loadCategories(true)
    const w = await render()
    expect(w.find('[data-test="no-categories"]').exists()).toBe(false)
    expect(w.find('form').exists()).toBe(true)
  })
})

describe('NewTicket subject limit', () => {
  async function withCategory() {
    stubCategories([{ id: 'c1', nameZh: '一般问题', nameEn: 'General', sort: 0, active: true }])
    await loadCategories(true)
    const w = await render()
    await w.find('textarea').setValue('body')
    return w
  }

  it('counts code points, so 200 emoji fit', async () => {
    const w = await withCategory()
    const input = w.find('[data-test="subject"]')
    expect(input.attributes('maxlength')).toBeUndefined()
    await input.setValue('😀'.repeat(200))
    expect(w.find('[data-test="subject-count"]').text()).toBe('200/200')
    expect(w.find('button.btn-primary').attributes('disabled')).toBeUndefined()
  })

  it('blocks submit past 200 code points', async () => {
    const w = await withCategory()
    await w.find('[data-test="subject"]').setValue('😀'.repeat(201))
    expect(w.find('[data-test="subject-count"]').text()).toBe('201/200')
    expect(w.find('button.btn-primary').attributes('disabled')).toBeDefined()
  })
})

describe('NewTicket attachments', () => {
  it('renders the composer and submits attachmentIds', async () => {
    stubCategories([{ id: 'c1', nameZh: '一般问题', nameEn: 'General', sort: 0, active: true }])
    await loadCategories(true)
    const w = await render()
    expect(w.find('[data-test="att-zone"]').exists()).toBe(true)
    const f = vi.mocked(fetch)
    f.mockImplementation(async () => new Response(JSON.stringify({ number: 7 }), { status: 201 }))
    w.findComponent(AttachmentComposer).vm.$emit('update:modelValue', [
      '0190a000-0000-7000-8000-000000000001',
    ])
    await w.find('[data-test="subject"]').setValue('Help')
    await w.find('textarea').setValue('body')
    await w.find('form').trigger('submit')
    await flushPromises()
    const post = f.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST')
    expect(post?.[0]).toBe('/api/tickets')
    expect(JSON.parse(((post?.[1] ?? {}) as RequestInit).body as string).attachmentIds).toEqual([
      '0190a000-0000-7000-8000-000000000001',
    ])
  })
})
