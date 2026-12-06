import { type AttachmentConfig, type AttachmentDto, MiB } from '@sub2api-ticket/shared'
import { ApiError, api, notifySessionInvalid } from './api'
import { readSession } from './session'

const UPLOAD_TIMEOUT_MS = 120_000

let configPromise: Promise<AttachmentConfig> | null = null

/** Fetched once per page session; a failure is not cached so the next attempt retries. */
export function getAttachmentConfig(): Promise<AttachmentConfig> {
  if (!configPromise) {
    const p = api<AttachmentConfig>('/api/attachments/config')
    configPromise = p
    p.catch(() => {
      if (configPromise === p) configPromise = null
    })
  }
  return configPromise
}

export function resetAttachmentConfigCache() {
  configPromise = null
}

export function uploadAttachment(
  file: Blob,
  filename: string,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<AttachmentDto> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ApiError(0, 'ABORTED', 'Aborted'))
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/attachments')
    const s = readSession()
    if (s) xhr.setRequestHeader('Authorization', `Bearer ${s.session}`)
    xhr.setRequestHeader('X-Filename', encodeURIComponent(filename))
    xhr.timeout = UPLOAD_TIMEOUT_MS
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total)
    }
    xhr.onload = () => {
      let json: unknown = null
      try {
        json = xhr.responseText ? JSON.parse(xhr.responseText) : null
      } catch {
        json = null
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(json as AttachmentDto)
      const err = (json as { error?: { code?: string; message?: string } } | null)?.error
      // A reverse proxy's own 413 page (e.g. nginx client_max_body_size) is not our JSON.
      const code = err?.code ?? (xhr.status === 413 ? 'ATTACHMENT_TOO_LARGE' : 'HTTP_ERROR')
      if (xhr.status === 401 && code === 'SESSION_INVALID') notifySessionInvalid()
      reject(new ApiError(xhr.status, code, err?.message ?? 'Request failed'))
    }
    xhr.onerror = () => reject(new ApiError(0, 'NETWORK_ERROR', 'Network error'))
    xhr.ontimeout = () => reject(new ApiError(0, 'NETWORK_TIMEOUT', 'Request timed out'))
    xhr.onabort = () => reject(new ApiError(0, 'ABORTED', 'Aborted'))
    signal?.addEventListener('abort', () => xhr.abort(), { once: true })
    xhr.send(file)
  })
}

export type CompressOptions = { maxEdge: number; quality: number; thresholdBytes: number }
export const COMPRESS_DEFAULTS: CompressOptions = {
  maxEdge: 2560,
  quality: 0.85,
  thresholdBytes: 1 * MiB,
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality))
}

/**
 * Downscales and re-encodes large raster images. Always falls back to the original on
 * anything unexpected (GIF, small images, missing browser APIs, decode errors, no gain).
 */
export async function compressImage(
  file: File,
  o: CompressOptions = COMPRESS_DEFAULTS,
): Promise<Blob> {
  if (file.type === 'image/gif') return file
  if (typeof createImageBitmap !== 'function') return file
  const outType = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/webp'
  let bitmap: ImageBitmap | null = null
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const longEdge = Math.max(bitmap.width, bitmap.height)
    if (file.size <= o.thresholdBytes && longEdge <= o.maxEdge) return file
    const scale = Math.min(1, o.maxEdge / longEdge)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx || typeof canvas.toBlob !== 'function') return file
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    let out = await toBlob(canvas, outType, o.quality)
    // Browsers that cannot encode WebP (Safari) silently return another type, usually PNG:
    // a downscaled PNG still beats uploading the original unresized.
    if (out && out.type !== outType && outType === 'image/webp') {
      out = out.type === 'image/png' ? out : await toBlob(canvas, 'image/png')
      if (out && out.type !== 'image/png') return file
    } else if (out && out.type !== outType) {
      return file
    }
    if (!out || out.size >= file.size) return file
    return out
  } catch {
    return file
  } finally {
    bitmap?.close()
  }
}
