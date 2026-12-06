import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAttachmentConfigCache } from '../src/attachments'
import AttachmentComposer from '../src/components/AttachmentComposer.vue'
import ReplyBox from '../src/components/ReplyBox.vue'
import { i18n } from '../src/i18n'

beforeEach(() => {
  resetAttachmentConfigCache()
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            maxBytes: 1000,
            maxPerMessage: 6,
            clientCompression: true,
            mimeTypes: ['image/png'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('ReplyBox attachments', () => {
  it('renders the composer and submits attachmentIds, also without text', async () => {
    const w = mount(ReplyBox, {
      props: { staff: false, busy: false },
      global: { plugins: [i18n] },
    })
    await flushPromises()
    expect(w.find('[data-test="att-zone"]').exists()).toBe(true)
    w.findComponent(AttachmentComposer).vm.$emit('update:modelValue', ['a1'])
    await flushPromises()
    await w.find('form').trigger('submit')
    expect(w.emitted('submit')?.[0]).toEqual([{ body: '', attachmentIds: ['a1'], kind: 'public' }])
  })
})
