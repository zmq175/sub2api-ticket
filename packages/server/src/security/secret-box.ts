import { deriveKey } from './derive-key'

export class SecretBoxError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SecretBoxError'
  }
}

const INFO = 'settings-secret'
const IV_BYTES = 12

function b64u(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function unb64u(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new SecretBoxError('malformed sealed secret')
  const std = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

async function aesKey(appSecret: string): Promise<CryptoKey> {
  const raw = await deriveKey(appSecret, INFO)
  return crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ])
}

/** AES-256-GCM with a random 12-byte IV: `v1.{iv}.{ciphertext+tag}` (base64url). */
export async function sealSecret(appSecret: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    await aesKey(appSecret),
    new TextEncoder().encode(plaintext),
  )
  return `v1.${b64u(iv)}.${b64u(new Uint8Array(ct))}`
}

export async function openSecret(appSecret: string, sealed: string): Promise<string> {
  const parts = sealed.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') throw new SecretBoxError('malformed sealed secret')
  try {
    const iv = unb64u(parts[1] as string)
    const ct = unb64u(parts[2] as string)
    if (iv.length !== IV_BYTES) throw new SecretBoxError('malformed sealed secret')
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      await aesKey(appSecret),
      ct as BufferSource,
    )
    return new TextDecoder().decode(pt)
  } catch (err) {
    if (err instanceof SecretBoxError) throw err
    // Never include the underlying message or any input in the error.
    throw new SecretBoxError('cannot open sealed secret')
  }
}
