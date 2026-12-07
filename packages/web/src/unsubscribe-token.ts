import { UNSUBSCRIBE_PREFS, type UnsubscribePref } from '@sub2api-ticket/shared'

/** Notification kinds an unsubscribe link can turn off: the server's list. */
export const UNSUBSCRIBE_KINDS = UNSUBSCRIBE_PREFS
export type UnsubscribeKind = UnsubscribePref

/**
 * The kind named in an unsubscribe token, read without verifying it (display only; the server
 * checks the MAC on submit). Token: base64url(UTF-8 "{userId}.{pref}.{mac}"). Null when unreadable.
 */
export function unsubscribeKind(token: string): UnsubscribeKind | null {
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(token)) return null
  try {
    const b64 = token.replaceAll('-', '+').replaceAll('_', '/')
    const bytes = Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')), (c) =>
      c.charCodeAt(0),
    )
    const parts = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('.')
    const kind = parts.length === 3 ? parts[1] : undefined
    return (UNSUBSCRIBE_KINDS as readonly string[]).includes(kind ?? '')
      ? (kind as UnsubscribeKind)
      : null
  } catch {
    return null
  }
}
