// Pure image sniffing and metadata stripping. Workers-safe: Uint8Array/DataView only.
import type { AttachmentMime } from '@sub2api-ticket/shared'

export interface ImageInfo {
  mime: AttachmentMime
  width: number | null
  height: number | null
}

export class ImageCorruptError extends Error {
  constructor(message = 'image structure is corrupt') {
    super(message)
    this.name = 'ImageCorruptError'
  }
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const startsWith = (b: Uint8Array, sig: number[], at = 0) =>
  b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v)

const ascii = (b: Uint8Array, at: number, len: number) => {
  let s = ''
  for (let i = 0; i < len; i++) s += String.fromCharCode(b[at + i] as number)
  return s
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength)

function sniff(b: Uint8Array): AttachmentMime | null {
  if (startsWith(b, PNG_SIG)) return 'image/png'
  if (startsWith(b, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (b.length >= 6 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a'))
    return 'image/gif'
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'image/webp'
  return null
}

type Size = { width: number | null; height: number | null }
const NO_SIZE: Size = { width: null, height: null }

function pngSize(b: Uint8Array): Size {
  if (b.length < 24 || ascii(b, 12, 4) !== 'IHDR') return NO_SIZE
  const v = view(b)
  return { width: v.getUint32(16), height: v.getUint32(20) }
}

function gifSize(b: Uint8Array): Size {
  if (b.length < 10) return NO_SIZE
  const v = view(b)
  return { width: v.getUint16(6, true), height: v.getUint16(8, true) }
}

function jpegSize(b: Uint8Array): Size {
  const v = view(b)
  let p = 2
  while (p + 4 <= b.length) {
    if (b[p] !== 0xff) return NO_SIZE
    const m = b[p + 1] as number
    if (m === 0xff) {
      p++
      continue
    }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) {
      p += 2
      continue
    }
    if (m === 0xd9 || m === 0xda) return NO_SIZE
    const len = v.getUint16(p + 2)
    if (len < 2) return NO_SIZE
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (len < 7 || p + 9 > b.length) return NO_SIZE
      return { height: v.getUint16(p + 5), width: v.getUint16(p + 7) }
    }
    p += 2 + len
  }
  return NO_SIZE
}

function webpSize(b: Uint8Array): Size {
  if (b.length < 20) return NO_SIZE
  const v = view(b)
  const type = ascii(b, 12, 4)
  if (type === 'VP8 ') {
    if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return NO_SIZE
    return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff }
  }
  if (type === 'VP8L') {
    if (b.length < 25 || b[20] !== 0x2f) return NO_SIZE
    const bits = v.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (type === 'VP8X') {
    if (b.length < 30) return NO_SIZE
    const u24 = (at: number) =>
      (b[at] as number) | ((b[at + 1] as number) << 8) | ((b[at + 2] as number) << 16)
    return { width: u24(24) + 1, height: u24(27) + 1 }
  }
  return NO_SIZE
}

/** Identify the image by magic bytes (never by extension) and read its dimensions if possible. */
export function inspectImage(bytes: Uint8Array): ImageInfo | null {
  const mime = sniff(bytes)
  if (!mime) return null
  const size =
    mime === 'image/png'
      ? pngSize(bytes)
      : mime === 'image/gif'
        ? gifSize(bytes)
        : mime === 'image/jpeg'
          ? jpegSize(bytes)
          : webpSize(bytes)
  return { mime, ...size }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

// ---------------------------------------------------------------- JPEG

/** Returns the Exif Orientation (1-8) of an APP1 payload, or null if absent. */
function exifOrientation(b: Uint8Array, start: number, end: number): number | null {
  // payload = "Exif\0\0" + TIFF
  const t = start + 6
  if (end - t < 8) throw new ImageCorruptError('exif too short')
  const order = ascii(b, t, 2)
  if (order !== 'II' && order !== 'MM') throw new ImageCorruptError('exif byte order')
  const le = order === 'II'
  const v = view(b)
  if (v.getUint16(t + 2, le) !== 42) throw new ImageCorruptError('exif magic')
  const ifd = t + v.getUint32(t + 4, le)
  if (ifd + 2 > end) throw new ImageCorruptError('exif ifd offset')
  const count = v.getUint16(ifd, le)
  if (ifd + 2 + count * 12 > end) throw new ImageCorruptError('exif ifd entries')
  for (let i = 0; i < count; i++) {
    const e = ifd + 2 + i * 12
    if (v.getUint16(e, le) === 0x0112) {
      const o = v.getUint16(e + 8, le)
      return o >= 1 && o <= 8 ? o : null
    }
  }
  return null
}

function orientationApp1(orientation: number, bigEndian: boolean): Uint8Array {
  const out = new Uint8Array(36)
  const v = new DataView(out.buffer)
  const le = !bigEndian
  v.setUint16(0, 0xffe1)
  v.setUint16(2, 34)
  out.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4) // "Exif\0\0"
  out.set(bigEndian ? [0x4d, 0x4d] : [0x49, 0x49], 10)
  v.setUint16(12, 42, le)
  v.setUint32(14, 8, le)
  v.setUint16(18, 1, le) // one IFD0 entry
  v.setUint16(20, 0x0112, le)
  v.setUint16(22, 3, le) // SHORT
  v.setUint32(24, 1, le)
  v.setUint16(28, orientation, le)
  v.setUint32(32, 0, le) // no next IFD
  return out
}

function stripJpeg(b: Uint8Array): Uint8Array {
  const v = view(b)
  const kept: { marker: number; data: Uint8Array }[] = []
  let orientation: number | null = null
  let bigEndian = false
  let p = 2
  for (;;) {
    if (p + 2 > b.length) throw new ImageCorruptError('jpeg: missing SOS')
    if (b[p] !== 0xff) throw new ImageCorruptError('jpeg: bad marker')
    const m = b[p + 1] as number
    if (m === 0xff) {
      p++
      continue
    }
    if (m === 0xda) break
    if (m === 0xd9) throw new ImageCorruptError('jpeg: EOI before SOS')
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) {
      kept.push({ marker: m, data: b.subarray(p, p + 2) })
      p += 2
      continue
    }
    if (p + 4 > b.length) throw new ImageCorruptError('jpeg: truncated segment')
    const len = v.getUint16(p + 2)
    if (len < 2 || p + 2 + len > b.length) throw new ImageCorruptError('jpeg: segment length')
    const seg = b.subarray(p, p + 2 + len)
    if (m === 0xe1 && len >= 8 && ascii(b, p + 4, 6) === 'Exif\0\0') {
      if (orientation === null) {
        const o = exifOrientation(b, p + 4, p + 2 + len)
        if (o !== null && o !== 1) {
          orientation = o
          bigEndian = b[p + 10] === 0x4d
        }
      }
    } else if (m !== 0xe1 && m !== 0xed && m !== 0xfe) {
      kept.push({ marker: m, data: seg })
    }
    p += 2 + len
  }
  const parts: Uint8Array[] = [b.subarray(0, 2)]
  let inserted = orientation === null
  for (const [i, s] of kept.entries()) {
    parts.push(s.data)
    if (!inserted && i === 0 && s.marker === 0xe0) {
      parts.push(orientationApp1(orientation as number, bigEndian))
      inserted = true
    }
  }
  if (!inserted) parts.splice(1, 0, orientationApp1(orientation as number, bigEndian))
  parts.push(b.subarray(p)) // SOS and everything after, verbatim
  return concat(parts)
}

// ---------------------------------------------------------------- PNG

const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'])

function stripPng(b: Uint8Array): Uint8Array {
  const v = view(b)
  const parts: Uint8Array[] = [b.subarray(0, 8)]
  let p = 8
  let first = true
  while (p < b.length) {
    if (p + 12 > b.length) throw new ImageCorruptError('png: truncated chunk')
    const len = v.getUint32(p)
    const end = p + 12 + len
    if (end > b.length) throw new ImageCorruptError('png: chunk length')
    const type = ascii(b, p + 4, 4)
    if (first && type !== 'IHDR') throw new ImageCorruptError('png: first chunk is not IHDR')
    first = false
    if (!PNG_DROP.has(type)) parts.push(b.subarray(p, end))
    p = end
    if (type === 'IEND') break // anything after IEND is not part of the image
  }
  if (first) throw new ImageCorruptError('png: no chunks')
  return concat(parts)
}

// ---------------------------------------------------------------- WebP

function stripWebp(b: Uint8Array): Uint8Array {
  const v = view(b)
  const riffEnd = Math.min(b.length, 8 + v.getUint32(4, true))
  const chunks: Uint8Array[] = []
  let p = 12
  while (p < riffEnd) {
    if (p + 8 > riffEnd) throw new ImageCorruptError('webp: truncated chunk')
    const len = v.getUint32(p + 4, true)
    const dataEnd = p + 8 + len
    if (dataEnd > riffEnd) throw new ImageCorruptError('webp: chunk length')
    const type = ascii(b, p, 4)
    const padded = Math.min(dataEnd + (len & 1), riffEnd)
    if (type !== 'EXIF' && type !== 'XMP ') {
      const chunk = new Uint8Array(8 + len + (len & 1))
      chunk.set(b.subarray(p, dataEnd))
      if (type === 'VP8X' && len >= 1) chunk[8] = (chunk[8] as number) & ~0x0c
      chunks.push(chunk)
    }
    p = padded
  }
  const body = concat(chunks)
  const out = new Uint8Array(12 + body.length)
  out.set(b.subarray(0, 12))
  new DataView(out.buffer).setUint32(4, out.length - 8, true)
  out.set(body, 12)
  return out
}

/**
 * Remove location/identifying metadata. JPEG keeps only the Exif Orientation; GIF is returned as is.
 * Throws ImageCorruptError when the container structure is invalid.
 */
export function stripMetadata(bytes: Uint8Array, mime: AttachmentMime): Uint8Array {
  try {
    switch (mime) {
      case 'image/jpeg':
        return stripJpeg(bytes)
      case 'image/png':
        return stripPng(bytes)
      case 'image/webp':
        return stripWebp(bytes)
      default:
        return bytes
    }
  } catch (e) {
    if (e instanceof ImageCorruptError) throw e
    throw new ImageCorruptError(e instanceof Error ? e.message : undefined)
  }
}
