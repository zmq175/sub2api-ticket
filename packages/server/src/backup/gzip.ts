// Workers-safe gzip of one archive segment, via CompressionStream (Workers and Node >= 22).

async function pipe(data: Uint8Array, transform: ReadableWritablePair<Uint8Array, Uint8Array>) {
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(data)
      c.close()
    },
  })
  const stream = source.pipeThrough(transform)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** One gzip member holding `data`. Members can be concatenated into one valid .gz file. */
export function gzip(data: Uint8Array): Promise<Uint8Array> {
  return pipe(data, new CompressionStream('gzip'))
}

/** Input that is not exactly one valid gzip member (corrupt, truncated, or several members). */
export class GunzipError extends Error {
  constructor(cause?: unknown) {
    super('gunzip: expected a single valid gzip member', { cause })
    this.name = 'GunzipError'
  }
}

/**
 * Decodes one gzip member: callers decode an archive segment by segment (each `.part` object is
 * one member). Every failure is a `GunzipError`. Detecting several concatenated members is
 * best-effort: runtimes disagree on that input (some Node builds decode every member, others and
 * Workers may stop or throw their own error), so a runtime error is mapped to `GunzipError` and a
 * runtime that decoded everything is caught by the trailer check below, which misses only the case
 * where all earlier members are empty. Read a whole multi-member archive with a streaming reader
 * such as Node's zlib instead.
 */
export async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  // 10-byte header + empty deflate block + 8-byte trailer.
  if (data.byteLength < 20) throw new GunzipError()
  let out: Uint8Array
  try {
    out = await pipe(data, new DecompressionStream('gzip'))
  } catch (e) {
    throw new GunzipError(e)
  }
  // The trailer's ISIZE is the member's length mod 2^32; with more members it describes only the
  // last one, so a runtime that decoded them all is caught here.
  const isize = new DataView(data.buffer, data.byteOffset + data.byteLength - 4, 4).getUint32(
    0,
    true,
  )
  if (isize !== out.byteLength % 2 ** 32) throw new GunzipError()
  return out
}
