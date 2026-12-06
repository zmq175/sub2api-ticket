import { describe, expect, test } from 'vitest'
import {
  assertSaneDimensions,
  ImageCorruptError,
  inspectImage,
  JPEG_MAX_SEGMENTS,
  jpegStripPieceCount,
  stripMetadata,
} from '../src/media/image'

const enc = new TextEncoder()
const str = (s: string) => enc.encode(s)
const cat = (...p: (Uint8Array | number[])[]) => {
  const parts = p.map((x) => (x instanceof Uint8Array ? x : Uint8Array.from(x)))
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0))
  let o = 0
  for (const x of parts) {
    out.set(x, o)
    o += x.length
  }
  return out
}
const u16 = (n: number, le = false) => (le ? [n & 255, n >> 8] : [n >> 8, n & 255])
const u32 = (n: number, le = false) => {
  const b = [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
  return le ? b.reverse() : b
}
const has = (hay: Uint8Array, needle: string) => {
  const n = str(needle)
  for (let i = 0; i + n.length <= hay.length; i++)
    if (n.every((v, j) => hay[i + j] === v)) return true
  return false
}
const indexOfSeq = (hay: Uint8Array, seq: number[]) => {
  for (let i = 0; i + seq.length <= hay.length; i++)
    if (seq.every((v, j) => hay[i + j] === v)) return i
  return -1
}

// ---- PNG
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff
  for (const x of b) c = (crcTable[(c ^ x) & 255] as number) ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const pngChunk = (type: string, data: Uint8Array | number[] = []) => {
  const d = data instanceof Uint8Array ? data : Uint8Array.from(data)
  const td = cat(str(type), d)
  return cat(u32(d.length), td, u32(crc32(td)))
}
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const ihdr = pngChunk('IHDR', [...u32(3), ...u32(2), 8, 2, 0, 0, 0])
const idat = pngChunk('IDAT', [0x78, 0x9c, 1, 2, 3])
const iend = pngChunk('IEND')
const png = (...mid: Uint8Array[]) => cat(PNG_SIG, ihdr, ...mid, idat, iend)

// ---- JPEG
const seg = (marker: number, payload: Uint8Array | number[]) => {
  const p = payload instanceof Uint8Array ? payload : Uint8Array.from(payload)
  return cat([0xff, marker], u16(p.length + 2), p)
}
const jfif = seg(0xe0, [...str('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0])
const sof0 = seg(0xc0, [8, ...u16(7), ...u16(5), 1, 1, 0x11, 0])
const sosAndAfter = cat(
  [0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0],
  [0x12, 0x34, 0xff, 0x00, 0x56],
  [0xff, 0xd9],
)
const jpeg = (...mid: Uint8Array[]) => cat([0xff, 0xd8], ...mid, sof0, sosAndAfter)

/** Exif APP1 with IFD0 {orientation?, GPS pointer} and a GPS IFD holding a sentinel string. */
function exifApp1(opts: { orientation: number | null; le: boolean }) {
  const { le, orientation } = opts
  const w16 = (n: number) => u16(n, le)
  const w32 = (n: number) => u32(n, le)
  const entries: number[][] = []
  if (orientation !== null)
    entries.push([...w16(0x0112), ...w16(3), ...w32(1), ...w16(orientation), 0, 0])
  const ifd0Len = 2 + (entries.length + 1) * 12 + 4
  const gpsOffset = 8 + ifd0Len
  entries.push([...w16(0x8825), ...w16(4), ...w32(1), ...w32(gpsOffset)])
  const sentinel = str('GPSLAT-SENTINEL\0')
  const gpsIfdLen = 2 + 12 + 4
  const ifd0 = cat(w16(entries.length), ...entries, w32(0))
  const gps = cat(
    w16(1),
    [...w16(0x0001), ...w16(2), ...w32(sentinel.length), ...w32(gpsOffset + gpsIfdLen)],
    w32(0),
    sentinel,
  )
  const tiff = cat(str(le ? 'II' : 'MM'), w16(42), w32(8), ifd0, gps)
  return seg(0xe1, cat(str('Exif\0\0'), tiff))
}

/** Reads orientation from the (only) Exif APP1 in `out`; returns [apps1Count, orientation|null]. */
function readExif(out: Uint8Array) {
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength)
  let p = 2
  let count = 0
  let orientation: number | null = null
  while (out[p] === 0xff && out[p + 1] !== 0xda) {
    const m = out[p + 1] as number
    const len = dv.getUint16(p + 2)
    if (m === 0xe1) {
      count++
      const t = p + 10
      const le = out[t] === 0x49
      const ifd = t + dv.getUint32(t + 4, le)
      const n = dv.getUint16(ifd, le)
      for (let i = 0; i < n; i++) {
        const e = ifd + 2 + i * 12
        if (dv.getUint16(e, le) === 0x0112) orientation = dv.getUint16(e + 8, le)
      }
    }
    p += 2 + len
  }
  return { count, orientation }
}

// ---- WebP
const riffChunk = (type: string, data: number[]) =>
  cat(str(type), u32(data.length, true), data, data.length & 1 ? [0] : [])
const webp = (...chunks: Uint8Array[]) => {
  const body = cat(str('WEBP'), ...chunks)
  return cat(str('RIFF'), u32(body.length, true), body)
}
const vp8xFlags = (flags: number) => riffChunk('VP8X', [flags, 0, 0, 0, ...[9, 0, 0], ...[4, 0, 0]]) // 10 x 5
const vp8 = riffChunk('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16(10, true), ...u16(5, true), 0])

describe('inspectImage', () => {
  test('detects each format by magic and reads dimensions', () => {
    expect(inspectImage(png())).toEqual({ mime: 'image/png', width: 3, height: 2 })
    expect(inspectImage(jpeg(jfif))).toEqual({ mime: 'image/jpeg', width: 5, height: 7 })
    const gif = cat(str('GIF89a'), u16(12, true), u16(34, true), [0, 0, 0], [0x3b])
    expect(inspectImage(gif)).toEqual({ mime: 'image/gif', width: 12, height: 34 })
    expect(inspectImage(cat(str('GIF87a'), u16(1, true), u16(1, true)))?.mime).toBe('image/gif')
    expect(inspectImage(webp(vp8))).toEqual({ mime: 'image/webp', width: 10, height: 5 })
    // VP8L: signature 0x2f, 14 bits (w-1), 14 bits (h-1)
    const bits = (20 - 1) | ((30 - 1) << 14)
    expect(inspectImage(webp(riffChunk('VP8L', [0x2f, ...u32(bits, true), 0])))).toEqual({
      mime: 'image/webp',
      width: 20,
      height: 30,
    })
    expect(inspectImage(webp(vp8xFlags(0x08), vp8))).toEqual({
      mime: 'image/webp',
      width: 10,
      height: 5,
    })
  })

  test('returns null dimensions when they cannot be parsed', () => {
    expect(inspectImage(cat([0xff, 0xd8, 0xff, 0xd9]))).toEqual({
      mime: 'image/jpeg',
      width: null,
      height: null,
    })
  })

  test('rejects svg, html, pdf, empty and short input', () => {
    for (const s of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '<!doctype html><p>', '%PDF-1.7'])
      expect(inspectImage(str(s))).toBeNull()
    expect(inspectImage(new Uint8Array(0))).toBeNull()
    expect(inspectImage(Uint8Array.from([0xff, 0xd8, 0xff]))?.mime).toBe('image/jpeg')
    expect(inspectImage(Uint8Array.from([1, 2, 3]))).toBeNull()
  })
})

describe('stripMetadata', () => {
  test('strips exif gps from jpeg', () => {
    const input = jpeg(jfif, exifApp1({ orientation: 1, le: false }))
    expect(has(input, 'GPSLAT-SENTINEL')).toBe(true)
    const out = stripMetadata(input, 'image/jpeg')
    expect(has(out, 'GPSLAT-SENTINEL')).toBe(false)
    expect(has(out, 'Exif\0\0')).toBe(false)
    expect(out.subarray(out.length - sosAndAfter.length)).toEqual(sosAndAfter)
    expect(inspectImage(out)).toMatchObject({ width: 5, height: 7 })
  })

  test.each([
    ['big endian', false],
    ['little endian', true],
  ])('keeps only orientation from exif (%s)', (_n, le) => {
    const out = stripMetadata(jpeg(jfif, exifApp1({ orientation: 6, le })), 'image/jpeg')
    expect(has(out, 'GPSLAT-SENTINEL')).toBe(false)
    expect(readExif(out)).toEqual({ count: 1, orientation: 6 })
    // APP1 comes right after APP0
    expect(indexOfSeq(out, [0xff, 0xe1])).toBe(2 + jfif.length)
    // and without APP0 right after SOI
    const noJfif = stripMetadata(jpeg(exifApp1({ orientation: 3, le })), 'image/jpeg')
    expect(indexOfSeq(noJfif, [0xff, 0xe1])).toBe(2)
    expect(readExif(noJfif)).toEqual({ count: 1, orientation: 3 })
  })

  test('strips xmp app1, app13 and comments but keeps icc', () => {
    const xmp = seg(
      0xe1,
      cat(str('http://ns.adobe.com/xap/1.0/\0'), str('<x:xmpmeta XMP-SENTINEL/>')),
    )
    const app13 = seg(0xed, cat(str('Photoshop 3.0\0'), str('IPTC-SENTINEL')))
    const com = seg(0xfe, str('COMMENT-SENTINEL'))
    const icc = seg(0xe2, cat(str('ICC_PROFILE\0'), [1, 1, 9, 9]))
    const adobe = seg(0xee, cat(str('Adobe'), [0, 100, 0, 0, 0, 0, 1]))
    const out = stripMetadata(jpeg(jfif, xmp, app13, com, icc, adobe), 'image/jpeg')
    for (const s of ['XMP-SENTINEL', 'IPTC-SENTINEL', 'COMMENT-SENTINEL'])
      expect(has(out, s)).toBe(false)
    expect(has(out, 'ICC_PROFILE')).toBe(true)
    expect(has(out, 'Adobe')).toBe(true)
    expect(has(out, 'JFIF')).toBe(true)
    expect(out).toEqual(jpeg(jfif, icc, adobe))
  })

  test('strips png text and exif chunks', () => {
    const input = png(
      pngChunk('tEXt', str('Author\0Author-SENTINEL')),
      pngChunk('eXIf', str('MM\0*EXIF-SENTINEL')),
      pngChunk('zTXt', [65, 0, 0, 1]),
      pngChunk('iTXt', [65, 0, 0, 0, 0, 0]),
      pngChunk('tIME', [7, 0xe9, 1, 1, 0, 0, 0]),
      pngChunk('gAMA', u32(45455)),
    )
    const out = stripMetadata(input, 'image/png')
    expect(has(out, 'Author-SENTINEL')).toBe(false)
    expect(has(out, 'EXIF-SENTINEL')).toBe(false)
    expect(out).toEqual(png(pngChunk('gAMA', u32(45455))))
    // every chunk's CRC is still valid
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength)
    let p = 8
    const types: string[] = []
    while (p < out.length) {
      const len = dv.getUint32(p)
      expect(dv.getUint32(p + 8 + len)).toBe(crc32(out.subarray(p + 4, p + 8 + len)))
      types.push(String.fromCharCode(...out.subarray(p + 4, p + 8)))
      p += 12 + len
    }
    expect(types).toEqual(['IHDR', 'gAMA', 'IDAT', 'IEND'])
  })

  test('strips webp exif and xmp and clears vp8x flags', () => {
    const input = webp(
      vp8xFlags(0x08 | 0x04 | 0x20 | 0x10),
      vp8,
      riffChunk('EXIF', [...str('EXIF-SENTINEL')]), // odd length, padded
      riffChunk('XMP ', [...str('XMP-SENTINEL!')]),
    )
    const out = stripMetadata(input, 'image/webp')
    expect(has(out, 'EXIF-SENTINEL')).toBe(false)
    expect(has(out, 'XMP-SENTINEL')).toBe(false)
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength)
    expect(dv.getUint32(4, true)).toBe(out.length - 8)
    expect(ascii4(out, 12)).toBe('VP8X')
    expect(out[20]).toBe(0x20 | 0x10)
    expect(inspectImage(out)).toEqual({ mime: 'image/webp', width: 10, height: 5 })
  })

  test('drops a trailer after EOI (MPF secondary image, motion photo) and ends at EOI', () => {
    const trailer = cat([0xff, 0xd8], exifApp1({ orientation: null, le: true }), [0xff, 0xd9])
    const input = cat(jpeg(jfif), trailer, str('MotionPhoto_Data GPSLAT-SENTINEL'))
    expect(has(input, 'GPSLAT-SENTINEL')).toBe(true)
    const out = stripMetadata(input, 'image/jpeg')
    expect(has(out, 'GPSLAT-SENTINEL')).toBe(false)
    expect(out).toEqual(jpeg(jfif))
    expect(Array.from(out.subarray(-2))).toEqual([0xff, 0xd9])
  })

  test('app segments use an allow-list', () => {
    const mpf = seg(0xe2, cat(str('MPF\0'), str('MM\0*MPF-SENTINEL')))
    const icc = seg(0xe2, cat(str('ICC_PROFILE\0'), [1, 1, 9, 9]))
    const jfxx = seg(0xe0, cat(str('JFXX\0'), [0x10, 1, 2]))
    const avi = seg(0xe0, cat(str('AVI1'), str('APP0-SENTINEL')))
    const app11 = seg(0xeb, cat(str('JP'), str('JUMBF-SENTINEL')))
    const app12 = seg(0xec, cat(str('Ducky'), str('APP12-SENTINEL')))
    const app15 = seg(0xef, str('APP15-SENTINEL'))
    const notAdobe = seg(0xee, str('Other-APP14-SENTINEL'))
    const app3 = seg(0xe3, str('APP3-SENTINEL'))
    const dqt = seg(0xdb, [0, ...new Array(64).fill(1)])
    const dri = seg(0xdd, u16(4))
    const out = stripMetadata(
      jpeg(jfif, jfxx, avi, mpf, icc, app11, app12, app15, notAdobe, app3, dqt, dri),
      'image/jpeg',
    )
    for (const s of ['MPF', 'APP0-', 'JUMBF', 'APP12', 'APP15', 'APP14', 'APP3'])
      expect(has(out, s)).toBe(false)
    expect(out).toEqual(jpeg(jfif, jfxx, icc, dqt, dri))
  })

  test('scan data keeps RST markers, stuffed zeros and fill bytes byte-exact', () => {
    const scan = cat(
      [0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0],
      [0x12, 0xff, 0xd0, 0x34, 0xff, 0x00, 0xff, 0xff, 0xff, 0xd1, 0x56, 0x78],
      [0xff, 0xff, 0xd9],
    )
    const input = cat([0xff, 0xd8], jfif, sof0, scan)
    expect(stripMetadata(input, 'image/jpeg')).toEqual(input)
  })

  test('progressive jpeg: metadata between scans is dropped, scans stay intact', () => {
    const sof2 = seg(0xc2, [8, ...u16(7), ...u16(5), 1, 1, 0x11, 0])
    const dht = seg(0xc4, [0, ...new Array(16).fill(0)])
    const scan1 = cat([0xff, 0xda, 0, 8, 1, 1, 0, 0, 0, 0], [1, 2, 0xff, 0x00, 3])
    const scan2 = cat([0xff, 0xda, 0, 8, 1, 1, 0, 1, 0x3f, 0], [4, 0xff, 0xd3, 5])
    const xmp = seg(0xe1, cat(str('http://ns.adobe.com/xap/1.0/\0'), str('XMP-SENTINEL')))
    const com = seg(0xfe, str('COMMENT-SENTINEL'))
    const input = cat([0xff, 0xd8], jfif, sof2, dht, scan1, xmp, com, dht, scan2, [0xff, 0xd9])
    const out = stripMetadata(input, 'image/jpeg')
    expect(has(out, 'XMP-SENTINEL')).toBe(false)
    expect(has(out, 'COMMENT-SENTINEL')).toBe(false)
    expect(out).toEqual(cat([0xff, 0xd8], jfif, sof2, dht, scan1, dht, scan2, [0xff, 0xd9]))
  })

  test('malformed exif is dropped instead of rejecting the image', () => {
    const bad = [
      seg(0xe1, cat(str('Exif\0\0'), str('MM'), u16(42), u32(0x1000), [0, 0, 0, 0])),
      seg(0xe1, cat(str('Exif\0\0'), str('XX'), u16(42), u32(8), [0, 0, 0, 0])),
      seg(0xe1, cat(str('Exif\0\0'), [1, 2])),
    ]
    for (const b of bad) {
      const out = stripMetadata(jpeg(jfif, b), 'image/jpeg')
      expect(indexOfSeq(out, [0xff, 0xe1])).toBe(-1)
      expect(out).toEqual(jpeg(jfif))
    }
  })

  test('strips vendor png exif chunk names', () => {
    const out = stripMetadata(
      png(pngChunk('exIf', str('EXIF1-SENTINEL')), pngChunk('zxIf', str('EXIF2-SENTINEL'))),
      'image/png',
    )
    expect(has(out, 'SENTINEL')).toBe(false)
    expect(out).toEqual(png())
  })

  test('webp output is never larger than the input', () => {
    const input = webp(vp8xFlags(0x08), vp8, riffChunk('EXIF', [...str('EXIF-SENTINEL')]))
    const out = stripMetadata(input, 'image/webp')
    expect(out.length).toBeLessThan(input.length)
    expect(stripMetadata(webp(vp8), 'image/webp')).toEqual(webp(vp8))
  })

  test('returns gif unchanged', () => {
    const gif = cat(str('GIF89a'), u16(1, true), u16(1, true), [0, 0, 0, 0x3b])
    expect(stripMetadata(gif, 'image/gif')).toEqual(gif)
  })

  test('malformed segments are reported, not thrown', () => {
    const cases: [Uint8Array, 'image/jpeg' | 'image/png' | 'image/webp'][] = [
      [cat([0xff, 0xd8], [0xff, 0xe1, 0xff, 0xff, 1, 2, 3]), 'image/jpeg'], // length beyond file
      [cat([0xff, 0xd8], jfif, sof0), 'image/jpeg'], // no SOS
      [cat([0xff, 0xd8], [0xff, 0xe0, 0, 1], sosAndAfter), 'image/jpeg'], // length < 2
      [cat(PNG_SIG, ihdr, [0x7f, 0xff, 0xff, 0xff], str('tEXt'), [1, 2, 3, 4]), 'image/png'],
      [cat(PNG_SIG, idat, iend), 'image/png'], // first chunk not IHDR
      [cat(PNG_SIG, ihdr, [0, 0, 0]), 'image/png'], // truncated chunk header
      [
        cat(
          str('RIFF'),
          u32(24, true),
          str('WEBP'),
          str('VP8 '),
          u32(0xfffffff0, true),
          [0, 0, 0, 0],
        ),
        'image/webp',
      ],
      [
        cat(str('RIFF'), u32(30, true), str('WEBP'), str('VP8 '), u32(4, true), [1, 2]),
        'image/webp',
      ],
      // jpeg without EOI
      [
        cat([0xff, 0xd8], jfif, sof0, [0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 1, 2, 3]),
        'image/jpeg',
      ],
      // png without IEND
      [cat(PNG_SIG, ihdr, idat), 'image/png'],
      // webp RIFF size < 4 or larger than the file
      [cat(str('RIFF'), u32(2, true), str('WEBP'), vp8), 'image/webp'],
      [cat(str('RIFF'), u32(1000, true), str('WEBP'), vp8), 'image/webp'],
    ]
    for (const [bytes, mime] of cases) {
      const t0 = performance.now()
      expect(() => stripMetadata(bytes, mime)).toThrow(ImageCorruptError)
      expect(performance.now() - t0).toBeLessThan(100)
    }
  })
})

function ascii4(b: Uint8Array, at: number) {
  return String.fromCharCode(...b.subarray(at, at + 4))
}

describe('assertSaneDimensions', () => {
  const pngOf = (w: number, h: number) =>
    cat(PNG_SIG, pngChunk('IHDR', [...u32(w), ...u32(h), 8, 2, 0, 0, 0]), idat, iend)
  test('rejects huge sides and pixel bombs', () => {
    for (const [w, h] of [
      [0xffffffff, 1],
      [1, 0xffffffff],
      [65536, 1],
      [20_000, 5_001],
    ] as const) {
      const info = inspectImage(pngOf(w, h))
      expect(info).toMatchObject({ width: w, height: h })
      expect(() => assertSaneDimensions(info as NonNullable<typeof info>)).toThrow(
        ImageCorruptError,
      )
    }
  })
  test('accepts normal and unknown sizes', () => {
    for (const [w, h] of [
      [65535, 1],
      [10_000, 10_000],
      [3, 2],
    ] as const) {
      const info = inspectImage(pngOf(w, h))
      expect(() => assertSaneDimensions(info as NonNullable<typeof info>)).not.toThrow()
    }
    expect(() =>
      assertSaneDimensions({ mime: 'image/jpeg', width: null, height: null }),
    ).not.toThrow()
  })
})

describe('jpeg segment cap', () => {
  const dri = seg(0xdd, [0, 4])
  const emptyScan = cat([0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0])
  const many = (n: number, s: Uint8Array) => cat(...new Array<Uint8Array>(n).fill(s))

  test('5000 tiny DRI segments before SOS is corrupt', () => {
    const input = cat([0xff, 0xd8], jfif, many(5000, dri), sof0, sosAndAfter)
    expect(() => stripMetadata(input, 'image/jpeg')).toThrow(ImageCorruptError)
  })

  test('5000 tiny scans is corrupt', () => {
    const input = cat([0xff, 0xd8], jfif, sof0, many(5000, emptyScan), [0xff, 0xd9])
    expect(() => stripMetadata(input, 'image/jpeg')).toThrow(ImageCorruptError)
  })

  test('alternating dropped APPn / kept DRI is corrupt', () => {
    const app = seg(0xe5, [1])
    const input = cat([0xff, 0xd8], jfif, many(3000, cat(app, dri)), sof0, sosAndAfter)
    expect(() => stripMetadata(input, 'image/jpeg')).toThrow(ImageCorruptError)
  })

  test('exactly JPEG_MAX_SEGMENTS segments is allowed (boundary, inclusive)', () => {
    expect(JPEG_MAX_SEGMENTS).toBe(4096)
    // jfif + sof0 + sos = 3 segments; pad with DRI up to the cap
    const ok = cat([0xff, 0xd8], jfif, many(JPEG_MAX_SEGMENTS - 3, dri), sof0, sosAndAfter)
    expect(stripMetadata(ok, 'image/jpeg')).toEqual(ok)
    const over = cat([0xff, 0xd8], jfif, many(JPEG_MAX_SEGMENTS - 2, dri), sof0, sosAndAfter)
    expect(() => stripMetadata(over, 'image/jpeg')).toThrow(ImageCorruptError)
  })

  test('progressive jpeg with ~10 scans and RST markers (not counted) stays byte-exact', () => {
    const sof2 = seg(0xc2, [8, ...u16(7), ...u16(5), 1, 1, 0x11, 0])
    const dht = seg(0xc4, [0, ...new Array(16).fill(0)])
    const rst = cat(...Array.from({ length: 5000 }, (_, i) => [0xff, 0xd0 + (i % 8), 7]))
    const scan = cat([0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0], [1, 0xff, 0x00, 2], rst)
    const input = cat(
      [0xff, 0xd8],
      jfif,
      sof2,
      ...Array.from({ length: 10 }, () => cat(dht, scan)),
      [0xff, 0xd9],
    )
    expect(stripMetadata(input, 'image/jpeg')).toEqual(input)
  })

  test('contiguous kept segments merge into a few output pieces', () => {
    const input = cat([0xff, 0xd8], jfif, many(3000, dri), sof0, sosAndAfter)
    expect(stripMetadata(input, 'image/jpeg')).toEqual(input)
    expect(jpegStripPieceCount(input)).toBeLessThanOrEqual(3)
  })
})
