import { MiB } from '@sub2api-ticket/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, setSessionInvalidHandler } from '../src/api'
import {
  compressImage,
  getAttachmentConfig,
  resetAttachmentConfigCache,
  uploadAttachment,
} from '../src/attachments'
import { SESSION_KEY } from '../src/session'

const DTO = {
  id: 'a1',
  mime: 'image/png',
  size: 3,
  width: 1,
  height: 1,
  filename: '图.png',
  url: '/api/files/a1?exp=1&sig=x',
  expiresAt: 1,
}

class FakeXhr {
  static last: FakeXhr
  headers: Record<string, string> = {}
  method = ''
  url = ''
  timeout = 0
  status = 0
  responseText = ''
  body: unknown
  aborted = false
  upload: { onprogress: ((e: unknown) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  ontimeout: (() => void) | null = null
  onabort: (() => void) | null = null
  constructor() {
    FakeXhr.last = this
  }
  open(m: string, u: string) {
    this.method = m
    this.url = u
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v
  }
  send(b: unknown) {
    this.body = b
  }
  abort() {
    this.aborted = true
    this.onabort?.()
  }
  respond(status: number, body: unknown) {
    this.status = status
    this.responseText = JSON.stringify(body)
    this.onload?.()
  }
}

beforeEach(() => {
  vi.stubGlobal('XMLHttpRequest', FakeXhr)
  sessionStorage.setItem(
    SESSION_KEY,
    JSON.stringify({
      session: 'tok',
      expiresAt: Date.now() + 1e6,
      user: { id: 'u', email: 'e', username: 'n', role: 'user' },
    }),
  )
  resetAttachmentConfigCache()
})
afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
  setSessionInvalidHandler(() => {})
})

describe('uploadAttachment', () => {
  it('reports progress and returns the dto', async () => {
    const seen: number[] = []
    const p = uploadAttachment(new Blob(['abc']), '图.png', (f) => seen.push(f))
    const x = FakeXhr.last
    expect(x.method).toBe('POST')
    expect(x.url).toBe('/api/attachments')
    expect(x.headers.Authorization).toBe('Bearer tok')
    expect(x.headers['X-Filename']).toBe('%E5%9B%BE.png')
    expect(x.timeout).toBe(120_000)
    x.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 })
    x.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 2 })
    x.respond(201, DTO)
    await expect(p).resolves.toEqual(DTO)
    expect(seen).toEqual([0.5, 1])
  })

  it('maps server error codes', async () => {
    const p = uploadAttachment(new Blob(['abc']), 'a.png', () => {})
    FakeXhr.last.respond(413, { error: { code: 'ATTACHMENT_TOO_LARGE', message: 'big' } })
    await expect(p).rejects.toMatchObject({ status: 413, code: 'ATTACHMENT_TOO_LARGE' })
    await expect(p).rejects.toBeInstanceOf(ApiError)
  })

  it('maps timeout, network failure and abort', async () => {
    const a = uploadAttachment(new Blob(['x']), 'a.png', () => {})
    FakeXhr.last.ontimeout?.()
    await expect(a).rejects.toMatchObject({ code: 'NETWORK_TIMEOUT' })
    const b = uploadAttachment(new Blob(['x']), 'a.png', () => {})
    FakeXhr.last.onerror?.()
    await expect(b).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
    const ctrl = new AbortController()
    const c = uploadAttachment(new Blob(['x']), 'a.png', () => {}, ctrl.signal)
    ctrl.abort()
    expect(FakeXhr.last.aborted).toBe(true)
    await expect(c).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('401 SESSION_INVALID triggers the session invalid handler', async () => {
    const handler = vi.fn()
    setSessionInvalidHandler(handler)
    const p = uploadAttachment(new Blob(['x']), 'a.png', () => {})
    FakeXhr.last.respond(401, { error: { code: 'SESSION_INVALID', message: 'no' } })
    await expect(p).rejects.toMatchObject({ code: 'SESSION_INVALID' })
    expect(handler).toHaveBeenCalledOnce()
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull()
  })
})

describe('getAttachmentConfig', () => {
  const cfg = {
    maxBytes: 10 * MiB,
    maxPerMessage: 6,
    clientCompression: true,
    mimeTypes: ['image/png'],
  }
  it('caches successes but not failures', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockImplementation(async () => new Response(JSON.stringify(cfg), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(getAttachmentConfig()).rejects.toBeInstanceOf(ApiError)
    await expect(getAttachmentConfig()).resolves.toEqual(cfg)
    await expect(getAttachmentConfig()).resolves.toEqual(cfg)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('compressImage', () => {
  function file(type: string, size: number) {
    return new File([new Uint8Array(size)], 'p', { type })
  }
  function stubCanvas(outSize: number, outType?: string) {
    const toBlob = vi.fn((cb: (b: Blob | null) => void, type: string, _q?: number) =>
      cb(new Blob([new Uint8Array(outSize)], { type: outType ?? type })),
    )
    const drawImage = vi.fn()
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage }), toBlob }
    const real = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((t: string) =>
      t === 'canvas' ? canvas : real(t)) as typeof document.createElement)
    return { canvas, toBlob }
  }
  function stubBitmap(width: number, height: number) {
    const close = vi.fn()
    const fn = vi.fn(async () => ({ width, height, close }))
    vi.stubGlobal('createImageBitmap', fn)
    return { fn, close }
  }
  afterEach(() => vi.restoreAllMocks())

  it('skips gif without decoding', async () => {
    const { fn } = stubBitmap(5000, 5000)
    const f = file('image/gif', 5 * MiB)
    expect(await compressImage(f)).toBe(f)
    expect(fn).not.toHaveBeenCalled()
  })

  it('skips small images within the edge limit', async () => {
    stubBitmap(800, 600)
    const { toBlob } = stubCanvas(10)
    const f = file('image/png', 500 * 1024)
    expect(await compressImage(f)).toBe(f)
    expect(toBlob).not.toHaveBeenCalled()
  })

  it('returns the original when decoding fails or APIs are missing', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('bad')))
    const f = file('image/jpeg', 2 * MiB)
    expect(await compressImage(f)).toBe(f)
    vi.stubGlobal('createImageBitmap', undefined)
    expect(await compressImage(f)).toBe(f)
  })

  it('downscales large images; jpeg stays jpeg, png becomes webp', async () => {
    const { close } = stubBitmap(5120, 2560)
    const { canvas, toBlob } = stubCanvas(100 * 1024)
    const j = await compressImage(file('image/jpeg', 3 * MiB))
    expect(j.type).toBe('image/jpeg')
    expect(canvas.width).toBe(2560)
    expect(canvas.height).toBe(1280)
    expect(toBlob.mock.calls[0]?.[1]).toBe('image/jpeg')
    expect(toBlob.mock.calls[0]?.[2]).toBe(0.85)
    const p = await compressImage(file('image/png', 3 * MiB))
    expect(p.type).toBe('image/webp')
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('returns the original when the output is not smaller or the type is unsupported', async () => {
    stubBitmap(1000, 1000)
    stubCanvas(3 * MiB)
    const f = file('image/png', 2 * MiB)
    expect(await compressImage(f)).toBe(f)
    vi.restoreAllMocks()
    stubBitmap(1000, 1000)
    stubCanvas(10, 'image/png') // the browser could not encode webp
    expect(await compressImage(f)).toBe(f)
  })
})
