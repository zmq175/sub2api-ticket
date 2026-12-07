// Workers-safe ustar writer and streaming reader (regular files only).

const BLOCK = 512
const NAME_MAX = 100
/** 11 octal digits. */
const OCTAL_MAX = 8 ** 11 - 1

/** End of archive: two zero blocks. */
export const TAR_EOF: Uint8Array = new Uint8Array(BLOCK * 2)

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0))

function octal(n: number, field: string): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0 || n > OCTAL_MAX) {
    throw new Error(`tar: ${field} out of range: ${n}`)
  }
  return ascii(`${n.toString(8).padStart(11, '0')}\0`)
}

function checksum(header: Uint8Array): number {
  let sum = 0
  // The checksum field itself counts as 8 spaces.
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] as number)
  return sum
}

/** One ustar entry: 512-byte header plus `data` zero-padded to a multiple of 512 bytes. */
export function tarEntry(name: string, data: Uint8Array, mtimeSec: number): Uint8Array {
  const nameBytes = new TextEncoder().encode(name)
  if (nameBytes.byteLength === 0 || nameBytes.byteLength > NAME_MAX) {
    throw new Error(`tar: entry name must be 1 to ${NAME_MAX} bytes: ${name}`)
  }
  const padded = Math.ceil(data.byteLength / BLOCK) * BLOCK
  const out = new Uint8Array(BLOCK + padded)
  const h = out.subarray(0, BLOCK)
  h.set(nameBytes, 0)
  h.set(ascii('0000644\0'), 100)
  h.set(ascii('0000000\0'), 108)
  h.set(ascii('0000000\0'), 116)
  h.set(octal(data.byteLength, 'size'), 124)
  h.set(octal(mtimeSec, 'mtime'), 136)
  h[156] = 0x30 // '0': regular file
  h.set(ascii('ustar\0'), 257)
  h.set(ascii('00'), 263)
  h.set(ascii(`${checksum(h).toString(8).padStart(6, '0')}\0 `), 148)
  out.set(data, BLOCK)
  return out
}

const EMPTY = new Uint8Array(0)

/** Bytes pulled from an async chunk source on demand. */
class ByteQueue {
  private chunks: Uint8Array[] = []
  /** Index of the first unread chunk, and the read offset inside it. */
  private first = 0
  private head = 0
  private size = 0
  private done = false

  constructor(private readonly source: AsyncIterator<Uint8Array>) {}

  /** True when `n` bytes are buffered; false when the source ended first. */
  async fill(n: number): Promise<boolean> {
    while (this.size < n && !this.done) {
      const r = await this.source.next()
      if (r.done) this.done = true
      else if (r.value.byteLength > 0) {
        this.chunks.push(r.value)
        this.size += r.value.byteLength
      }
    }
    return this.size >= n
  }

  /** Removes `n` buffered bytes into a new array (`fill(n)` must have returned true). */
  take(n: number): Uint8Array {
    const out = new Uint8Array(n)
    let at = 0
    while (at < n) {
      const c = this.chunks[this.first] as Uint8Array
      const k = Math.min(n - at, c.byteLength - this.head)
      out.set(c.subarray(this.head, this.head + k), at)
      at += k
      this.head += k
      if (this.head === c.byteLength) {
        // Release the consumed chunk now: a large chunk must not stay reachable until compaction.
        this.chunks[this.first] = EMPTY
        this.first++
        this.head = 0
      }
    }
    // Drop consumed chunks in bulk (tiny chunks would make per-chunk shift() quadratic).
    if (this.first > 64 && this.first * 2 > this.chunks.length) {
      this.chunks = this.chunks.slice(this.first)
      this.first = 0
    }
    this.size -= n
    return out
  }

  async read(n: number, what: string): Promise<Uint8Array> {
    if (!(await this.fill(n))) throw new Error(`tar: truncated archive (${what})`)
    return this.take(n)
  }
}

function text(b: Uint8Array): string {
  const end = b.indexOf(0)
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    end < 0 ? b : b.subarray(0, end),
  )
}

function parseOctal(b: Uint8Array, field: string): number {
  const s = String.fromCharCode(...b)
    .replace(/[\0 ]+$/, '')
    .replace(/^ +/, '')
  if (!/^[0-7]{1,11}$/.test(s)) throw new Error(`tar: bad ${field} field`)
  return Number.parseInt(s, 8)
}

/**
 * Reads ustar entries from a byte stream of any chunking. Throws on a bad checksum, a non-regular
 * entry, an entry larger than `maxEntryBytes` (checked before its data is buffered), or a stream
 * that ends before the end-of-archive block.
 */
export async function* parseTar(
  chunks: AsyncIterable<Uint8Array>,
  opts: { maxEntryBytes?: number } = {},
): AsyncGenerator<{ name: string; data: Uint8Array }> {
  const q = new ByteQueue(chunks[Symbol.asyncIterator]())
  for (;;) {
    const h = await q.read(BLOCK, 'header')
    if (h.every((b) => b === 0)) {
      const second = await q.read(BLOCK, 'end of archive')
      if (!second.every((b) => b === 0)) throw new Error('tar: bad end-of-archive block')
      return
    }
    if (parseOctal(h.subarray(148, 156), 'checksum') !== checksum(h)) {
      throw new Error('tar: header checksum mismatch')
    }
    if (text(h.subarray(257, 263)) !== 'ustar') throw new Error('tar: not a ustar header')
    const type = h[156]
    if (type !== 0x30 && type !== 0) throw new Error(`tar: unsupported entry type ${type}`)
    const prefix = text(h.subarray(345, 500))
    const base = text(h.subarray(0, NAME_MAX))
    const name = prefix ? `${prefix}/${base}` : base
    const size = parseOctal(h.subarray(124, 136), 'size')
    if (opts.maxEntryBytes !== undefined && size > opts.maxEntryBytes) {
      throw new Error(`tar: entry too large: ${name} (${size} bytes)`)
    }
    const data = await q.read(size, name)
    const pad = (BLOCK - (size % BLOCK)) % BLOCK
    if (pad > 0) await q.read(pad, name)
    yield { name, data }
  }
}
