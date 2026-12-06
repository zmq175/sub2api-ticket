const keyCache = new Map<string, Promise<Uint8Array>>()

/** HKDF-SHA256(secret, info) -> 32 bytes, one purpose per `info`. WebCrypto only; cached per secret. */
export function deriveKey(secret: string, info: string): Promise<Uint8Array> {
  const cacheKey = `${info}\0${secret}`
  let k = keyCache.get(cacheKey)
  if (!k) {
    k = (async () => {
      const enc = new TextEncoder()
      const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, [
        'deriveBits',
      ])
      const bits = await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode(info) },
        base,
        256,
      )
      return new Uint8Array(bits)
    })()
    keyCache.set(cacheKey, k)
    // Do not cache a rejection: later requests must retry derivation.
    k.catch(() => keyCache.delete(cacheKey))
  }
  return k
}
