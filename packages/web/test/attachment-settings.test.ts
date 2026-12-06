import { MiB } from '@sub2api-ticket/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { auth } from '../src/auth'
import { i18n } from '../src/i18n'
import AttachmentSettingsAdmin from '../src/pages/AttachmentSettingsAdmin.vue'
import { createAppRouter } from '../src/router'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const defaults = {
  maxBytes: 10 * MiB,
  maxPerMessage: 6,
  dailyBytesPerUser: 100 * MiB,
  clientCompression: true,
}

afterEach(() => vi.unstubAllGlobals())

function stub(putResponse: () => Response) {
  const f = vi
    .fn()
    .mockImplementation(async (_p: string, init?: RequestInit) =>
      init?.method === 'PUT' ? putResponse() : json(defaults),
    )
  vi.stubGlobal('fetch', f)
  return f
}
const putOf = (f: ReturnType<typeof vi.fn>) =>
  f.mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PUT')

describe('AttachmentSettingsAdmin', () => {
  it('settings page converts MB to bytes and shows server error', async () => {
    const f = stub(() => json({ error: { code: 'VALIDATION_FAILED', message: 'x' } }, 422))
    const w = mount(AttachmentSettingsAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    expect((w.get('#att-max-mb').element as HTMLInputElement).value).toBe('10')
    await w.get('#att-max-mb').setValue('2.5')
    await w.get('#att-per-message').setValue('8')
    await w.get('#att-daily-mb').setValue('200')
    await w.get('#att-compress').setValue(false)
    await w.get('form').trigger('submit')
    await flushPromises()
    const put = putOf(f)
    expect(put?.[0]).toBe('/api/admin/settings/attachments')
    expect(JSON.parse(((put?.[1] ?? {}) as RequestInit).body as string)).toEqual({
      maxBytes: 2.5 * MiB,
      maxPerMessage: 8,
      dailyBytesPerUser: 200 * MiB,
      clientCompression: false,
    })
    expect(w.find('.error-text').exists()).toBe(true)
    expect(w.find('.error-text').text()).toBe(i18n.global.t('errors.VALIDATION_FAILED'))
  })

  it('shows a success notice after saving', async () => {
    stub(() => json(defaults))
    const w = mount(AttachmentSettingsAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain(i18n.global.t('attachmentSettings.saved'))
  })

  it('cannot save until the settings have loaded; retry loads them', async () => {
    let failGet = true
    const f = vi.fn().mockImplementation(async (_p: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return json(defaults)
      if (failGet) return json({ error: { code: 'INTERNAL', message: 'x' } }, 500)
      return json({ ...defaults, maxPerMessage: 9 })
    })
    vi.stubGlobal('fetch', f)
    const w = mount(AttachmentSettingsAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.find('.error-text').exists()).toBe(true)
    const save = w.get('button.btn-primary')
    expect(save.attributes('disabled')).toBeDefined()
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(putOf(f)).toBeUndefined()
    failGet = false
    await w.get('[data-test="att-settings-retry"]').trigger('click')
    await flushPromises()
    expect(w.find('.error-text').exists()).toBe(false)
    expect(w.find('[data-test="att-settings-retry"]').exists()).toBe(false)
    expect((w.get('#att-per-message').element as HTMLInputElement).value).toBe('9')
    expect(w.get('button.btn-primary').attributes('disabled')).toBeUndefined()
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(putOf(f)).toBeDefined()
  })

  it('rejects out-of-range values without calling the server', async () => {
    const f = stub(() => json(defaults))
    const w = mount(AttachmentSettingsAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('#att-max-mb').setValue('26')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(putOf(f)).toBeUndefined()
    expect(w.find('.error-text').exists()).toBe(true)
    await w.get('#att-max-mb').setValue('0.05')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(putOf(f)).toBeUndefined()
    await w.get('#att-max-mb').setValue('10')
    await w.get('#att-per-message').setValue('21')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(putOf(f)).toBeUndefined()
  })
})

describe('router', () => {
  beforeEach(() => {
    window.happyDOM.setURL('http://localhost/')
  })
  const user = { id: 'u', email: 'a@b.c', username: 'a', role: 'user' } as const
  it('settings route requires admin', async () => {
    auth.user = user
    auth.role = 'agent'
    const r = createAppRouter()
    await r.push('/admin/settings/attachments')
    expect(r.currentRoute.value.path).toBe('/')
    auth.role = 'admin'
    await r.push('/admin/settings/attachments')
    expect(r.currentRoute.value.path).toBe('/admin/settings/attachments')
    auth.user = null
    auth.role = 'user'
  })
})
