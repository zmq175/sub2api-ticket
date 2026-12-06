import { expect, test } from 'vitest'
import type { BlobStore } from '../src/storage/types'

export const newKey = () => `att/2026/12/${crypto.randomUUID()}`

async function readAll(s: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(s).arrayBuffer())
}

/** Registers the behaviour every BlobStore must share (call inside a describe). */
export function storeContract(make: () => Promise<BlobStore> | BlobStore): void {
  test('put then get returns same bytes and size', async () => {
    const store = await make()
    const key = newKey()
    const data = new Uint8Array([0, 1, 2, 250, 255, 7])
    await store.put(key, data, 'image/png')
    const got = await store.get(key)
    expect(got?.size).toBe(data.byteLength)
    expect(Array.from(await readAll((got as NonNullable<typeof got>).body))).toEqual(
      Array.from(data),
    )
    await store.delete(key)
  })
  test('get missing returns null', async () => {
    const store = await make()
    expect(await store.get(newKey())).toBeNull()
  })
  test('delete is idempotent', async () => {
    const store = await make()
    const key = newKey()
    await store.put(key, new Uint8Array([1]), 'image/png')
    await store.delete(key)
    await store.delete(key)
    expect(await store.get(key)).toBeNull()
  })
  test('check passes on a usable store', async () => {
    const store = await make()
    await expect(store.check()).resolves.toBeUndefined()
  })
  test('rejects keys outside att/yyyy/mm/uuid', async () => {
    const store = await make()
    const bad = ['../x', 'att/2026/12/../../etc', '/etc/passwd', 'att/2026/12/not-a-uuid']
    for (const k of bad) {
      await expect(store.put(k, new Uint8Array([1]), 'image/png')).rejects.toThrow()
      await expect(store.get(k)).rejects.toThrow()
      await expect(store.delete(k)).rejects.toThrow()
    }
  })
}
