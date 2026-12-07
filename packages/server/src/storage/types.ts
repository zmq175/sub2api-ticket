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

/**
 * Exactly the keys `uploadAttachment` generates: `att/<yyyy>/<mm>/<lower-case uuid>`. Stores accept
 * more (backup segments, the probe), so every attachment path that takes a key from a database row
 * checks it here first: a crafted or restored row must never reach a backup segment.
 */
const ATTACHMENT_KEY =
  /^att\/\d{4}\/\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isAttachmentKey(key: string): boolean {
  return ATTACHMENT_KEY.test(key)
}

export function assertAttachmentKey(key: string): void {
  if (!isAttachmentKey(key)) throw new Error(`invalid attachment storage key: ${key}`)
}
