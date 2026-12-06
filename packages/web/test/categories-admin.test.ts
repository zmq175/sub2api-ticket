import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../src/i18n'
import CategoriesAdmin from '../src/pages/CategoriesAdmin.vue'

afterEach(() => vi.unstubAllGlobals())

describe('CategoriesAdmin', () => {
  it('sends sort 0 when the sort field is cleared', async () => {
    const f = vi
      .fn()
      .mockImplementation(
        async () =>
          new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
      )
    vi.stubGlobal('fetch', f)
    const w = mount(CategoriesAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    const inputs = w.findAll('input')
    await inputs[0]?.setValue('甲')
    await inputs[1]?.setValue('A')
    await w.find('input[type="number"]').setValue('')
    await w.find('form').trigger('submit')
    await flushPromises()
    const post = f.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'POST')
    expect(post).toBeDefined()
    const init = (post?.[1] ?? {}) as RequestInit
    expect(JSON.parse(init.body as string)).toMatchObject({ sort: 0 })
  })
})
