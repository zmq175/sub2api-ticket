import { AwsClient } from 'aws4fetch'
import { assertStorageKey, type BlobStore } from './types'

export interface S3Options {
  endpoint: string
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  forcePathStyle: boolean
  /** Health check timeout (default 5 s). */
  checkTimeoutMs?: number
}

/** S3-compatible store (AWS S3, MinIO, ...). Workers-safe: only fetch + WebCrypto. */
export function createS3Store(o: S3Options, fetchImpl: typeof fetch = fetch): BlobStore {
  const client = new AwsClient({
    accessKeyId: o.accessKeyId,
    secretAccessKey: o.secretAccessKey,
    service: 's3',
    region: o.region,
  })
  const base = new URL(o.endpoint)
  // Keep any endpoint path prefix (e.g. a gateway mounted at /s3), minus trailing slashes.
  const prefix = base.pathname.replace(/\/+$/, '')
  const bucketUrl = o.forcePathStyle
    ? `${base.protocol}//${base.host}${prefix}/${o.bucket}`
    : `${base.protocol}//${o.bucket}.${base.host}${prefix}`
  const urlOf = (key: string) => {
    assertStorageKey(key)
    return `${bucketUrl}/${key}`
  }
  const send = async (url: string, init: RequestInit, signal?: AbortSignal) =>
    fetchImpl(await client.sign(url, init), signal ? { signal } : undefined)
  const fail = (op: string, res: Response) => new Error(`s3 ${op} failed: ${res.status}`)

  return {
    kind: 's3',
    async put(key, data, contentType) {
      const res = await send(urlOf(key), {
        method: 'PUT',
        body: data,
        headers: { 'content-type': contentType },
      })
      if (!res.ok) throw fail('put', res)
    },
    async get(key) {
      const res = await send(urlOf(key), { method: 'GET' })
      if (res.status === 404) {
        await res.body?.cancel()
        return null
      }
      if (!res.ok || !res.body) throw fail('get', res)
      const len = Number(res.headers.get('content-length'))
      if (Number.isFinite(len) && res.headers.has('content-length'))
        return { body: res.body, size: len }
      const buf = new Uint8Array(await res.arrayBuffer())
      return { body: new Response(buf).body as ReadableStream<Uint8Array>, size: buf.byteLength }
    },
    async delete(key) {
      const res = await send(urlOf(key), { method: 'DELETE' })
      await res.body?.cancel()
      if (!res.ok && res.status !== 404) throw fail('delete', res)
    },
    async check() {
      // HEAD bucket: the access key needs s3:ListBucket (or bucket-level HEAD) permission.
      const signal = AbortSignal.timeout(o.checkTimeoutMs ?? 5000)
      const res = await send(bucketUrl, { method: 'HEAD' }, signal)
      await res.body?.cancel()
      if (!res.ok) throw fail('check', res)
    },
  }
}
