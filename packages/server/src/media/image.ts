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

/**
 * Output assembled from views into the input plus a few small inserted pieces, copied into ONE
 * buffer sized up front: stripping never holds more than input + output in memory.
 */
class Pieces {
  private parts: Uint8Array[] = []
  private size = 0
  add(p: Uint8Array) {
    if (p.length === 0) return
    this.size += p.length
    const last = this.parts[this.parts.length - 1]
    if (last && p.buffer === last.buffer && p.byteOffset === last.byteOffset + last.byteLength) {
      // contiguous in the same buffer: grow the last view instead of keeping millions of tiny ones
      this.parts[this.parts.length - 1] = new Uint8Array(
        last.buffer,
        last.byteOffset,
        last.length + p.length,
      )
      return
    }
    this.parts.push(p)
  }
  /** Total bytes collected so far. */
  get length() {
    return this.size
  }
  /** Insert `p` at byte offset `at` of the output, splitting the view that spans it. */
  insert(at: number, p: Uint8Array) {
    let o = 0
    for (let i = 0; i < this.parts.length; i++) {
      const part = this.parts[i] as Uint8Array
      if (at <= o + part.length) {
        const k = at - o
        this.parts.splice(i, 1, part.subarray(0, k), p, part.subarray(k))
        this.size += p.length
        return
      }
      o += part.length
    }
    this.parts.push(p)
    this.size += p.length
  }
  get count() {
    return this.parts.length
  }
  join(): Uint8Array {
    const out = new Uint8Array(this.size)
    let o = 0
    for (const p of this.parts) {
      out.set(p, o)
      o += p.length
    }
    return out
  }
}

// ---------------------------------------------------------------- JPEG

/** Returns the Exif Orientation (1-8) of an APP1 payload, or null if absent or malformed. */
function exifOrientation(b: Uint8Array, start: number, end: number): number | null {
  try {
    // payload = "Exif\0\0" + TIFF
    const t = start + 6
    if (end - t < 8) return null
    const order = ascii(b, t, 2)
    if (order !== 'II' && order !== 'MM') return null
    const le = order === 'II'
    const v = view(b)
    if (v.getUint16(t + 2, le) !== 42) return null
    const ifd = t + v.getUint32(t + 4, le)
    if (ifd + 2 > end) return null
    const count = v.getUint16(ifd, le)
    if (ifd + 2 + count * 12 > end) return null
    for (let i = 0; i < count; i++) {
      const e = ifd + 2 + i * 12
      if (v.getUint16(e, le) === 0x0112) {
        const o = v.getUint16(e + 8, le)
        return o >= 1 && o <= 8 ? o : null
      }
    }
    return null
  } catch {
    return null
  }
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

const isApp = (m: number) => m >= 0xe0 && m <= 0xef
const isStandalone = (m: number) => m === 0x01 || (m >= 0xd0 && m <= 0xd8)

/** APPn allow-list: JFIF/JFXX APP0, ICC APP2, Adobe APP14. Everything else (Exif, XMP, MPF, ...) goes. */
function keepApp(b: Uint8Array, m: number, payload: number, end: number): boolean {
  const starts = (sig: string) =>
    end - payload >= sig.length && ascii(b, payload, sig.length) === sig
  if (m === 0xe0) return starts('JFIF\0') || starts('JFXX\0')
  if (m === 0xe2) return starts('ICC_PROFILE\0')
  if (m === 0xee) return starts('Adobe')
  return false
}

/** End (exclusive) of the entropy-coded data starting at `p`: the next real marker. */
function scanEnd(b: Uint8Array, p: number): number {
  for (;;) {
    const i = b.indexOf(0xff, p)
    if (i < 0 || i + 1 >= b.length) throw new ImageCorruptError('jpeg: missing EOI')
    const n = b[i + 1] as number
    if (n === 0x00 || (n >= 0xd0 && n <= 0xd7) || n === 0xff) {
      // stuffed zero, restart marker or fill byte: still scan data
      p = n === 0xff ? i + 1 : i + 2
      continue
    }
    return i
  }
}

/** Max non-RST markers/segments accepted in one JPEG; real files have a few dozen at most. */
export const JPEG_MAX_SEGMENTS = 4096

function stripJpeg(b: Uint8Array): Uint8Array {
  return stripJpegPieces(b).join()
}

/** Number of output views the JPEG stripper holds before joining (memory-shape check in tests). */
export function jpegStripPieceCount(b: Uint8Array): number {
  return stripJpegPieces(b).count
}

function stripJpegPieces(b: Uint8Array): Pieces {
  const v = view(b)
  let segments = 0
  const out = new Pieces()
  out.add(b.subarray(0, 2))
  let orientation: number | null = null
  let bigEndian = false
  // Where a rebuilt orientation APP1 goes: after SOI, or after an APP0 that directly follows it.
  let app1At = 2
  let sawSos = false
  let p = 2
  for (;;) {
    if (p + 2 > b.length)
      throw new ImageCorruptError(sawSos ? 'jpeg: missing EOI' : 'jpeg: missing SOS')
    if (b[p] !== 0xff) throw new ImageCorruptError('jpeg: bad marker')
    const m = b[p + 1] as number
    if (m === 0xff) {
      p++
      continue
    }
    if (m === 0xd9) {
      if (!sawSos) throw new ImageCorruptError('jpeg: EOI before SOS')
      out.add(b.subarray(p, p + 2)) // anything after EOI (MPF images, trailers) is dropped
      break
    }
    if (++segments > JPEG_MAX_SEGMENTS) throw new ImageCorruptError('jpeg: too many segments')
    if (isStandalone(m)) {
      out.add(b.subarray(p, p + 2))
      p += 2
      continue
    }
    if (p + 4 > b.length) throw new ImageCorruptError('jpeg: truncated segment')
    const len = v.getUint16(p + 2)
    const end = p + 2 + len
    if (len < 2 || end > b.length) throw new ImageCorruptError('jpeg: segment length')
    let keep: boolean
    if (isApp(m)) {
      keep = keepApp(b, m, p + 4, end)
      if (m === 0xe1 && orientation === null && len >= 8 && ascii(b, p + 4, 6) === 'Exif\0\0') {
        const o = exifOrientation(b, p + 4, end)
        if (o !== null && o !== 1) {
          orientation = o
          bigEndian = b[p + 10] === 0x4d
        }
      }
    } else {
      keep = m !== 0xfe // COM
    }
    if (keep) {
      const first = m === 0xe0 && out.length === 2
      out.add(b.subarray(p, end))
      if (first) app1At = out.length
    }
    p = end
    if (m === 0xda) {
      sawSos = true
      const e = scanEnd(b, p)
      out.add(b.subarray(p, e))
      p = e
    }
  }
  if (orientation !== null) out.insert(app1At, orientationApp1(orientation, bigEndian))
  return out
}

// ---------------------------------------------------------------- PNG

const PNG_DROP = new Set(['eXIf', 'exIf', 'zxIf', 'tEXt', 'zTXt', 'iTXt', 'tIME'])

function stripPng(b: Uint8Array): Uint8Array {
  const v = view(b)
  const out = new Pieces()
  out.add(b.subarray(0, 8))
  let p = 8
  let first = true
  let sawEnd = false
  while (p < b.length) {
    if (p + 12 > b.length) throw new ImageCorruptError('png: truncated chunk')
    const len = v.getUint32(p)
    const end = p + 12 + len
    if (end > b.length) throw new ImageCorruptError('png: chunk length')
    const type = ascii(b, p + 4, 4)
    if (first && type !== 'IHDR') throw new ImageCorruptError('png: first chunk is not IHDR')
    first = false
    if (!PNG_DROP.has(type)) out.add(b.subarray(p, end))
    p = end
    if (type === 'IEND') {
      sawEnd = true
      break // anything after IEND is not part of the image
    }
  }
  if (first) throw new ImageCorruptError('png: no chunks')
  if (!sawEnd) throw new ImageCorruptError('png: missing IEND')
  return out.join()
}

// ---------------------------------------------------------------- WebP

function stripWebp(b: Uint8Array): Uint8Array {
  const v = view(b)
  const riffSize = v.getUint32(4, true)
  if (riffSize < 4 || 8 + riffSize > b.length) throw new ImageCorruptError('webp: riff size')
  const riffEnd = 8 + riffSize
  // Pass 1: validate and size the output, so the result is ONE allocation (<= input size).
  type Keep = { p: number; dataEnd: number; padded: number; type: string }
  const keep: Keep[] = []
  let total = 12
  let p = 12
  while (p < riffEnd) {
    if (p + 8 > riffEnd) throw new ImageCorruptError('webp: truncated chunk')
    const len = v.getUint32(p + 4, true)
    const dataEnd = p + 8 + len
    if (dataEnd > riffEnd) throw new ImageCorruptError('webp: chunk length')
    const type = ascii(b, p, 4)
    const next = Math.min(dataEnd + (len & 1), riffEnd)
    const padded = next - p
    if (type !== 'EXIF' && type !== 'XMP ') {
      keep.push({ p, dataEnd, padded, type })
      total += padded
    }
    p = next
  }
  // Pass 2: copy (pad bytes are 0 in the fresh buffer).
  const out = new Uint8Array(total)
  out.set(b.subarray(0, 12))
  new DataView(out.buffer).setUint32(4, total - 8, true)
  let o = 12
  for (const k of keep) {
    out.set(b.subarray(k.p, k.dataEnd), o)
    if (k.type === 'VP8X' && k.dataEnd > k.p + 8) out[o + 8] = (out[o + 8] as number) & ~0x0c
    o += k.padded
  }
  return out
}

const MAX_SIDE = 65535
const MAX_PIXELS = 100_000_000

/**
 * Rejects sides over 65535 or more than 100 megapixels: such headers are corrupt or decompression
 * bombs (and would overflow the INTEGER width/height columns). Unknown sizes pass.
 */
export function assertSaneDimensions(info: ImageInfo): void {
  const { width: w, height: h } = info
  if (w === null || h === null) return
  if (w > MAX_SIDE || h > MAX_SIDE || w * h > MAX_PIXELS) {
    throw new ImageCorruptError('image dimensions out of range')
  }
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
