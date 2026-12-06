// Minimal valid image bytes for attachment tests.
const enc = new TextEncoder()
export const str = (s: string) => enc.encode(s)
export const cat = (...p: (Uint8Array | number[])[]) => {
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
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]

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
const pngChunk = (type: string, d: Uint8Array = new Uint8Array()) => {
  const td = cat(str(type), d)
  return cat(u32(d.length), td, u32(crc32(td)))
}

/** 3x2 PNG; `padding` extra bytes inside IDAT make it arbitrarily large. */
export function makePng(padding = 0): Uint8Array {
  return cat(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    pngChunk('IHDR', Uint8Array.from([...u32(3), ...u32(2), 8, 2, 0, 0, 0])),
    pngChunk('IDAT', cat([0x78, 0x9c, 1, 2, 3], new Uint8Array(padding))),
    pngChunk('IEND'),
  )
}

const seg = (marker: number, payload: Uint8Array | number[]) => {
  const p = payload instanceof Uint8Array ? payload : Uint8Array.from(payload)
  return cat([0xff, marker], u16(p.length + 2), p)
}

export const GPS_SENTINEL = 'GPSLAT-SENTINEL'

/** 5x7 JPEG with an Exif APP1 whose GPS IFD holds GPS_SENTINEL. */
export function makeJpegWithGps(): Uint8Array {
  const w16 = (n: number) => u16(n)
  const w32 = (n: number) => u32(n)
  const entries = [[...w16(0x8825), ...w16(4), ...w32(1), ...w32(8 + 2 + 12 + 4)]]
  const gpsOffset = 8 + 2 + 12 + 4
  const sentinel = str(`${GPS_SENTINEL}\0`)
  const ifd0 = cat(w16(1), ...entries, w32(0))
  const gps = cat(
    w16(1),
    [...w16(1), ...w16(2), ...w32(sentinel.length), ...w32(gpsOffset + 2 + 12 + 4)],
    w32(0),
    sentinel,
  )
  const tiff = cat(str('MM'), w16(42), w32(8), ifd0, gps)
  return cat(
    [0xff, 0xd8],
    seg(0xe0, [...str('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    seg(0xe1, cat(str('Exif\0\0'), tiff)),
    seg(0xc0, [8, ...u16(7), ...u16(5), 1, 1, 0x11, 0]),
    [0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9],
  )
}

export const hasBytes = (hay: Uint8Array, needle: string) => {
  const n = str(needle)
  for (let i = 0; i + n.length <= hay.length; i++)
    if (n.every((v, j) => hay[i + j] === v)) return true
  return false
}
