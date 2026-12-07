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

/**
 * Decodes exactly one gzip member (one segment). Runtimes differ on concatenated members (Node
 * decodes them all, others may stop or fail), so that input is rejected: read a whole multi-member
 * archive with a streaming reader such as Node's zlib instead.
 */
export async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  const out = await pipe(data, new DecompressionStream('gzip'))
  // The trailer's ISIZE is the member's length mod 2^32; with more members it describes only the last.
  if (data.byteLength < 18) throw new Error('gunzip: truncated gzip member')
  const isize = new DataView(data.buffer, data.byteOffset + data.byteLength - 4, 4).getUint32(
    0,
    true,
  )
  if (isize !== out.byteLength % 2 ** 32) throw new Error('gunzip: expected a single gzip member')
  return out
}
