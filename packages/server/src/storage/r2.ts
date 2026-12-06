import { assertStorageKey, type BlobStore } from './types'

/** Cloudflare R2 binding store. Workers-safe. */
export function createR2Store(bucket: R2Bucket): BlobStore {
  return {
    kind: 'r2',
    async put(key, data, contentType) {
      assertStorageKey(key)
      await bucket.put(key, data, { httpMetadata: { contentType } })
    },
    async get(key) {
      assertStorageKey(key)
      const obj = await bucket.get(key)
      return obj ? { body: obj.body, size: obj.size } : null
    },
    async delete(key) {
      assertStorageKey(key)
      await bucket.delete(key)
    },
    async check() {
      await bucket.list({ limit: 1 })
    },
  }
}
