export interface StoredObject {
  body: ReadableStream<Uint8Array>
  size: number
}

export interface BlobStore {
  readonly kind: 'memory' | 'local' | 's3' | 'r2'
  put(key: string, data: Uint8Array, contentType: string): Promise<void>
  get(key: string): Promise<StoredObject | null>
  /** Succeeds when the object does not exist. */
  delete(key: string): Promise<void>
  /** Throws when the store is unusable. */
  check(): Promise<void>
}

/**
 * Object keys: `att/yyyy/mm/<uuid>`, backup segments `backups/<uuid>/<NNNNN>.part` and the health
 * probe. Anything else (traversal, absolute) throws.
 */
const KEY =
  /^(att\/\d{4}\/\d{2}\/[0-9a-f-]{36}|backups\/[0-9a-f-]{36}\/\d{5}\.part|healthz\/probe)$/

export function assertStorageKey(key: string): void {
  if (!KEY.test(key)) throw new Error(`invalid storage key: ${key}`)
}
