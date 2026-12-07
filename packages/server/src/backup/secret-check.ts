// Workers-safe. Lets restore tell whether its APP_SECRET is the one the backup was made with,
// without putting anything secret into the archive.
import { deriveKey } from '../security/derive-key'

function toBase64Url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** `base64url(HMAC-SHA256(HKDF(appSecret, 'backup-secret-check'), backupId))`. */
export async function secretCheck(appSecret: string, backupId: string): Promise<string> {
  const raw = await deriveKey(appSecret, 'backup-secret-check')
  const key = await crypto.subtle.importKey(
    'raw',
    raw as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(backupId))
  return toBase64Url(new Uint8Array(mac))
}
