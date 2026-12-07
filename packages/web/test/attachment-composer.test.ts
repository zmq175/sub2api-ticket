import type { AttachmentConfig, AttachmentDto } from '@sub2api-ticket/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../src/api'
import AttachmentComposer from '../src/components/AttachmentComposer.vue'
import { i18n } from '../src/i18n'

const att = vi.hoisted(() => ({
  uploadAttachment: vi.fn(),
  compressImage: vi.fn(),
  COMPRESS_DEFAULTS: { maxEdge: 2560, quality: 0.85, thresholdBytes: 1024 * 1024 },
}))
vi.mock('../src/attachments', () => att)

const config: AttachmentConfig = {
  maxBytes: 1000,
  maxPerMessage: 2,
  clientCompression: true,
  mimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
}

function dto(id: string): AttachmentDto {
  return {
    id,
    mime: 'image/png',
    size: 3,
    width: 1,
    height: 1,
    filename: `${id}.png`,
    url: `/api/files/${id}`,
    expiresAt: 1,
    purgedAt: null,
  }
}
function png(name = 'a.png', size = 10) {
  return new File([new Uint8Array(size)], name, { type: 'image/png' })
}

type Deferred = { resolve: (d: AttachmentDto) => void; reject: (e: unknown) => void }
let pending: Deferred[]
let fetchMock: ReturnType<typeof vi.fn>

function mountComposer(over: Partial<AttachmentConfig> = {}, modelValue: string[] = []) {
  return mount(AttachmentComposer, {
    props: {
      modelValue,
      config: { ...config, ...over },
      'onUpdate:modelValue': (v: string[]) => w.setProps({ modelValue: v }),
    },
    global: { plugins: [i18n] },
  })
}
let w: ReturnType<typeof mountComposer>

function paste(target: { trigger: (e: string, o?: object) => Promise<void> }, files: File[]) {
  return target.trigger('paste', { clipboardData: { files } })
}

beforeEach(() => {
  i18n.global.locale.value = 'zh-CN'
  pending = []
  att.compressImage.mockReset().mockImplementation(async (f: File) => f)
  att.uploadAttachment.mockReset().mockImplementation(
    (_b: Blob, _n: string, onProgress: (f: number) => void) =>
      new Promise<AttachmentDto>((resolve, reject) => {
        onProgress(0.4)
        pending.push({ resolve, reject })
      }),
  )
  fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }),
  )
})
afterEach(() => {
  w?.unmount()
  vi.unstubAllGlobals()
})

describe('AttachmentComposer', () => {
  it('paste adds files and uploads once, showing progress', async () => {
    w = mountComposer()
    await paste(w, [png()])
    await flushPromises()
    expect(att.uploadAttachment).toHaveBeenCalledTimes(1)
    expect(att.uploadAttachment.mock.calls[0]?.[1]).toBe('a.png')
    expect(w.find('[data-test="att-progress"]').attributes('style')).toContain('40%')
    pending[0]?.resolve(dto('a1'))
    await flushPromises()
    expect(w.emitted('update:modelValue')?.at(-1)).toEqual([['a1']])
  })

  function pasteEvent(files: File[], types: string[]) {
    const ev = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'clipboardData', { value: { files, types } })
    return ev
  }

  it('a files-only paste is taken over by the composer', async () => {
    w = mountComposer()
    const ev = pasteEvent([png()], ['Files'])
    w.element.dispatchEvent(ev)
    await flushPromises()
    expect(ev.defaultPrevented).toBe(true)
    expect(att.uploadAttachment).toHaveBeenCalledTimes(1)
  })

  it('a paste with text and files lets the text through and still adds the files', async () => {
    w = mountComposer()
    const ev = pasteEvent([png()], ['text/plain', 'Files'])
    w.element.dispatchEvent(ev)
    await flushPromises()
    expect(ev.defaultPrevented).toBe(false)
    expect(att.uploadAttachment).toHaveBeenCalledTimes(1)
  })

  it('ignores a paste without files so text pasting is untouched', async () => {
    w = mountComposer()
    await paste(w, [])
    expect(att.uploadAttachment).not.toHaveBeenCalled()
  })

  it('drop adds files', async () => {
    w = mountComposer()
    await w.trigger('drop', { dataTransfer: { files: [png()] } })
    await flushPromises()
    expect(att.uploadAttachment).toHaveBeenCalledTimes(1)
  })

  it('rejects unsupported types without uploading', async () => {
    w = mountComposer()
    await paste(w, [new File(['x'], 'a.svg', { type: 'image/svg+xml' })])
    await flushPromises()
    expect(att.uploadAttachment).not.toHaveBeenCalled()
    expect(w.text()).toContain(String(i18n.global.t('errors.ATTACHMENT_TYPE_UNSUPPORTED')))
  })

  it('respects maxPerMessage', async () => {
    w = mountComposer()
    await paste(w, [png('1.png'), png('2.png'), png('3.png')])
    await flushPromises()
    expect(att.uploadAttachment).toHaveBeenCalledTimes(2)
    expect(w.text()).toContain('最多 2 张')
    expect(w.find('input[type="file"]').attributes('disabled')).toBeDefined()
    await paste(w, [png('4.png')])
    await flushPromises()
    expect(att.uploadAttachment).toHaveBeenCalledTimes(2)
  })

  it('remove calls delete for an uploaded item and still removes when it fails', async () => {
    fetchMock.mockImplementation(
      async () => new Response('{"error":{"code":"X","message":"m"}}', { status: 500 }),
    )
    w = mountComposer()
    await paste(w, [png()])
    await flushPromises()
    pending[0]?.resolve(dto('a1'))
    await flushPromises()
    await w.find('[data-test="att-remove"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/attachments/a1',
      expect.objectContaining({ method: 'DELETE' }),
    )
    expect(w.find('[data-test="att-item"]').exists()).toBe(false)
    expect(w.emitted('update:modelValue')?.at(-1)).toEqual([[]])
  })

  it('removing an in-flight item aborts it without calling delete', async () => {
    w = mountComposer()
    await paste(w, [png()])
    await flushPromises()
    const signal = att.uploadAttachment.mock.calls[0]?.[3] as AbortSignal
    await w.find('[data-test="att-remove"]').trigger('click')
    expect(signal.aborted).toBe(true)
    pending[0]?.reject(new ApiError(0, 'ABORTED', 'x'))
    await flushPromises()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(w.find('[data-test="att-item"]').exists()).toBe(false)
  })

  it('emits busy while uploading', async () => {
    w = mountComposer()
    await paste(w, [png()])
    await flushPromises()
    expect(w.emitted('busy')?.at(-1)).toEqual([true])
    pending[0]?.resolve(dto('a1'))
    await flushPromises()
    expect(w.emitted('busy')?.at(-1)).toEqual([false])
  })

  it('shows a localized error for failed uploads and excludes them from ids', async () => {
    w = mountComposer()
    await paste(w, [png()])
    await flushPromises()
    pending[0]?.reject(new ApiError(413, 'ATTACHMENT_TOO_LARGE', 'big'))
    await flushPromises()
    expect(w.text()).toContain(String(i18n.global.t('errors.ATTACHMENT_TOO_LARGE')))
    expect(w.emitted('update:modelValue')?.at(-1) ?? [[]]).toEqual([[]])
    expect(w.emitted('busy')?.at(-1)).toEqual([false])
  })

  it('does not upload when still over maxBytes after compression', async () => {
    w = mountComposer()
    await paste(w, [png('big.png', 5000)])
    await flushPromises()
    expect(att.uploadAttachment).not.toHaveBeenCalled()
    expect(w.text()).toContain(String(i18n.global.t('errors.ATTACHMENT_TOO_LARGE')))
  })

  it('compresses by default and the original toggle bypasses compression', async () => {
    w = mountComposer()
    const box = w.find('[data-test="att-original"]')
    expect((box.element as HTMLInputElement).checked).toBe(false)
    await paste(w, [png('1.png')])
    await flushPromises()
    expect(att.compressImage).toHaveBeenCalledTimes(1)
    await box.setValue(true)
    await paste(w, [png('2.png')])
    await flushPromises()
    expect(att.compressImage).toHaveBeenCalledTimes(1)
    expect(att.uploadAttachment).toHaveBeenCalledTimes(2)
  })

  it('compresses files above maxBytes even when maxBytes is under 1 MiB', async () => {
    const small = new Blob([new Uint8Array(300 * 1024)], { type: 'image/jpeg' })
    att.compressImage.mockImplementation(async () => small)
    w = mountComposer({ maxBytes: 500 * 1024 })
    const jpg = new File([new Uint8Array(900 * 1000)], 'p.jpg', { type: 'image/jpeg' })
    await paste(w, [jpg])
    await flushPromises()
    expect(att.compressImage).toHaveBeenCalledWith(jpg, {
      maxEdge: 2560,
      quality: 0.85,
      thresholdBytes: 500 * 1024,
    })
    expect(att.uploadAttachment.mock.calls[0]?.[0]).toBe(small)
  })

  it('original defaults to checked when client compression is off', () => {
    w = mountComposer({ clientCompression: false })
    expect((w.find('[data-test="att-original"]').element as HTMLInputElement).checked).toBe(true)
  })

  it('clears the list without DELETE when the parent resets the ids', async () => {
    w = mountComposer()
    await paste(w, [png()])
    await flushPromises()
    pending[0]?.resolve(dto('a1'))
    await flushPromises()
    await w.setProps({ modelValue: [] })
    expect(w.find('[data-test="att-item"]').exists()).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uploads at most two files at a time and shows the rest as queued', async () => {
    w = mountComposer({ maxPerMessage: 6 })
    await paste(
      w,
      ['1', '2', '3', '4', '5'].map((n) => png(`${n}.png`)),
    )
    await flushPromises()
    expect(att.uploadAttachment).toHaveBeenCalledTimes(2)
    expect(w.findAll('[data-test="att-queued"]')).toHaveLength(3)
    expect(w.emitted('busy')?.at(-1)).toEqual([true])
    pending[0]?.resolve(dto('a1'))
    await flushPromises()
    expect(att.uploadAttachment).toHaveBeenCalledTimes(3)
    expect(w.findAll('[data-test="att-queued"]')).toHaveLength(2)
    pending[1]?.reject(new ApiError(500, 'X', 'x'))
    pending[2]?.resolve(dto('a3'))
    await flushPromises()
    expect(att.uploadAttachment).toHaveBeenCalledTimes(5)
    expect(w.findAll('[data-test="att-queued"]')).toHaveLength(0)
    pending[3]?.resolve(dto('a4'))
    pending[4]?.resolve(dto('a5'))
    await flushPromises()
    expect(w.emitted('update:modelValue')?.at(-1)).toEqual([['a1', 'a3', 'a4', 'a5']])
    expect(w.emitted('busy')?.at(-1)).toEqual([false])
  })

  it('removing a queued item never uploads it', async () => {
    w = mountComposer({ maxPerMessage: 6 })
    await paste(
      w,
      ['1', '2', '3'].map((n) => png(`${n}.png`)),
    )
    await flushPromises()
    await w.findAll('[data-test="att-remove"]')[2]?.trigger('click')
    pending[0]?.resolve(dto('a1'))
    await flushPromises()
    expect(att.uploadAttachment).toHaveBeenCalledTimes(2)
    expect(att.compressImage).toHaveBeenCalledTimes(2)
  })

  it('revokes blob urls on unmount', async () => {
    w = mountComposer()
    await paste(w, [png()])
    await flushPromises()
    w.unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:x')
  })
})

describe('AttachmentComposer (P2 leftovers)', () => {
  it('says how many files were left out past maxPerMessage', async () => {
    w = mountComposer()
    await paste(w, [png('1.png'), png('2.png'), png('3.png'), png('4.png')])
    await flushPromises()
    expect(att.uploadAttachment).toHaveBeenCalledTimes(2)
    const note = w.get('[data-test="att-overflow"]')
    expect(note.attributes('role')).toBe('alert')
    expect(note.text()).toBe(String(i18n.global.t('attachments.overflow', { n: 2, max: 2 })))
    // removing one frees a slot and clears the notice
    await w.find('[data-test="att-remove"]').trigger('click')
    expect(w.find('[data-test="att-overflow"]').exists()).toBe(false)
  })

  it('names the file in each remove button', async () => {
    w = mountComposer()
    await paste(w, [png('cat.png'), png('dog.png')])
    await flushPromises()
    expect(w.findAll('[data-test="att-remove"]').map((b) => b.attributes('aria-label'))).toEqual([
      String(i18n.global.t('attachments.removeNamed', { name: 'cat.png' })),
      String(i18n.global.t('attachments.removeNamed', { name: 'dog.png' })),
    ])
  })

  it('exposes upload progress as a progressbar', async () => {
    w = mountComposer()
    await paste(w, [png()])
    await flushPromises()
    const bar = w.get('[role="progressbar"]')
    expect(bar.attributes()).toMatchObject({
      'aria-valuenow': '40',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
    })
    expect(bar.attributes('aria-label')).toContain('a.png')
  })

  it('leaving a child element during a drag keeps the highlight', async () => {
    w = mountComposer()
    await paste(w, [png()])
    await flushPromises()
    const zone = w.get('[data-test="att-zone"]')
    const highlighted = () => zone.classes().includes('border-primary')
    await zone.trigger('dragenter')
    await w.get('[data-test="att-item"]').trigger('dragenter')
    await w.get('[data-test="att-item"]').trigger('dragleave')
    expect(highlighted()).toBe(true)
    await zone.trigger('dragleave')
    expect(highlighted()).toBe(false)
    await zone.trigger('dragenter')
    await zone.trigger('drop', { dataTransfer: { files: [] } })
    expect(highlighted()).toBe(false)
    await zone.trigger('dragenter')
    expect(highlighted()).toBe(true)
  })
})
