import { RetentionSettings } from '@sub2api-ticket/shared'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../src/i18n'
import RetentionAdmin from '../src/pages/RetentionAdmin.vue'

const URL_PATH = '/api/admin/settings/retention'
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
/** happy-dom has no window.confirm: stub it (unstubbed by vi.unstubAllGlobals). */
const stubConfirm = (answer: boolean) => {
  const f = vi.fn((_message?: string) => answer)
  vi.stubGlobal('confirm', f)
  return f
}
const tt = (key: string, args?: Record<string, unknown>) =>
  args ? i18n.global.t(key, args) : i18n.global.t(key)

function stub(stored: RetentionSettings) {
  const f = vi.fn().mockImplementation(async (p: string, init: RequestInit = {}) => {
    if (p === URL_PATH && init.method === 'PUT') return json(JSON.parse(init.body as string))
    if (p === URL_PATH) return json(stored)
    return json({})
  })
  vi.stubGlobal('fetch', f)
  return f
}
const puts = (f: ReturnType<typeof vi.fn>) =>
  f.mock.calls.filter((c) => c[0] === URL_PATH && (c[1] as RequestInit).method === 'PUT')
const bodyOf = (call: unknown[] | undefined) =>
  JSON.parse(((call?.[1] ?? {}) as RequestInit).body as string)
const mountPage = () => mount(RetentionAdmin, { global: { plugins: [i18n] } })
const submit = async (w: VueWrapper) => {
  await w.get('#retention-form').trigger('submit')
  await flushPromises()
}
const DEFAULTS: RetentionSettings = { outboxDays: 90, auditDays: 0, closedAttachmentDays: 0 }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('RetentionAdmin', () => {
  it('shows 0 as forever and saves a schema-valid body', async () => {
    const f = stub(DEFAULTS)
    const confirm = stubConfirm(true)
    const w = mountPage()
    await flushPromises()
    expect((w.get('#ret-outbox').element as HTMLInputElement).value).toBe('90')
    expect(w.get('[data-test="ret-outbox-state"]').text()).toBe(
      tt('retention.afterDays', { n: 90 }),
    )
    expect(w.get('[data-test="ret-audit-state"]').text()).toBe(tt('retention.forever'))
    expect((w.get('#ret-att-on').element as HTMLInputElement).checked).toBe(false)
    expect(w.find('#ret-att-days').exists()).toBe(false)
    expect(w.find('[data-test="ret-risk"]').exists()).toBe(false)

    await w.get('#ret-outbox').setValue('0')
    expect(w.get('[data-test="ret-outbox-state"]').text()).toBe(tt('retention.forever'))
    await w.get('#ret-audit').setValue('365')
    await submit(w)
    const body = bodyOf(puts(f)[0])
    expect(body).toEqual({ outboxDays: 0, auditDays: 365, closedAttachmentDays: 0 })
    expect(RetentionSettings.safeParse(body).success).toBe(true)
    // Attachment deletion stayed off: nothing to confirm.
    expect(confirm).not.toHaveBeenCalled()
    expect(w.find('[data-test="saved"]').exists()).toBe(true)
    await w.get('#ret-audit').setValue('400')
    expect(w.find('[data-test="saved"]').exists()).toBe(false)
  })

  it.each([
    ['#ret-outbox', '3', 'retention.outboxDays', 7],
    ['#ret-outbox', '3651', 'retention.outboxDays', 7],
    ['#ret-audit', '29', 'retention.auditDays', 30],
    ['#ret-audit', '45.5', 'retention.auditDays', 30],
  ])('rejects %s = %s without calling the server', async (sel, value, field, min) => {
    const f = stub(DEFAULTS)
    const w = mountPage()
    await flushPromises()
    await w.get(sel).setValue(value)
    await submit(w)
    expect(puts(f)).toHaveLength(0)
    expect(w.get('[data-test="form-error"]').text()).toBe(
      tt('retention.errDays', { field: tt(field), min }),
    )
  })

  it('warns about deleting closed-ticket attachments and asks before saving', async () => {
    const f = stub(DEFAULTS)
    const confirm = stubConfirm(false)
    const w = mountPage()
    await flushPromises()
    await w.get('#ret-att-on').setValue(true)
    expect(w.get('[data-test="ret-risk"]').text()).toBe(tt('retention.risk'))
    await w.get('#ret-att-days').setValue('60')

    await submit(w)
    expect(confirm).toHaveBeenCalledWith(tt('retention.confirm', { n: 60 }))
    expect(puts(f)).toHaveLength(0)
    expect(w.find('[data-test="saved"]').exists()).toBe(false)

    confirm.mockReturnValue(true)
    await submit(w)
    const body = bodyOf(puts(f)[0])
    expect(body).toEqual({ outboxDays: 90, auditDays: 0, closedAttachmentDays: 60 })
    expect(RetentionSettings.safeParse(body).success).toBe(true)
  })

  it('rejects attachment days below 30 before asking', async () => {
    const f = stub(DEFAULTS)
    const confirm = stubConfirm(true)
    const w = mountPage()
    await flushPromises()
    await w.get('#ret-att-on').setValue(true)
    await w.get('#ret-att-days').setValue('10')
    await submit(w)
    expect(confirm).not.toHaveBeenCalled()
    expect(puts(f)).toHaveLength(0)
    expect(w.get('[data-test="form-error"]').text()).toBe(
      tt('retention.errDays', { field: tt('retention.closedAttachments'), min: 30 }),
    )
  })

  it('asks again only when attachment deletion gets stricter', async () => {
    const f = stub({ outboxDays: 90, auditDays: 0, closedAttachmentDays: 180 })
    const confirm = stubConfirm(true)
    const w = mountPage()
    await flushPromises()
    expect((w.get('#ret-att-on').element as HTMLInputElement).checked).toBe(true)
    expect((w.get('#ret-att-days').element as HTMLInputElement).value).toBe('180')
    // The risk stays visible while the deletion is on.
    expect(w.find('[data-test="ret-risk"]').exists()).toBe(true)

    await w.get('#ret-outbox').setValue('30')
    await submit(w)
    expect(confirm).not.toHaveBeenCalled()
    expect(bodyOf(puts(f)[0]).closedAttachmentDays).toBe(180)

    await w.get('#ret-att-days').setValue('365')
    await submit(w)
    expect(confirm).not.toHaveBeenCalled()

    await w.get('#ret-att-days').setValue('90')
    await submit(w)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(bodyOf(puts(f)[2]).closedAttachmentDays).toBe(90)

    await w.get('#ret-att-on').setValue(false)
    expect(w.find('[data-test="ret-risk"]').exists()).toBe(false)
    await submit(w)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(bodyOf(puts(f)[3]).closedAttachmentDays).toBe(0)
  })
})
