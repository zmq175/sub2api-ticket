import { assertStorageKey, type BlobStore } from './types'

/** In-process store for tests. Workers-safe. */
export function createMemoryStore(): BlobStore {
  const objects = new Map<string, Uint8Array>()
  return {
    kind: 'memory',
    async put(key, data) {
      assertStorageKey(key)
      objects.set(key, data.slice())
    },
    async get(key) {
      assertStorageKey(key)
      const data = objects.get(key)
      if (!data) return null
      return {
        body: new Response(data.slice()).body as ReadableStream<Uint8Array>,
        size: data.byteLength,
      }
    },
    async delete(key) {
      assertStorageKey(key)
      objects.delete(key)
    },
    async check() {},
  }
}
