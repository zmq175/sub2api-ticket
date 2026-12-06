import type { Role } from '@sub2api-ticket/shared'
import type { SessionData, SessionUser } from './types'
import { applyUiParams } from './ui'

export const SESSION_KEY = 'st_session'
const SCRUB_PARAMS = ['token', 'user_id', 'src_url', 'src_host']

export type ApiFn = <T>(path: string, init?: RequestInit) => Promise<T>
export type BootstrapResult =
  | { user: SessionUser; role: Role }
  | { error: 'NO_TOKEN' | 'EXCHANGE_FAILED'; code?: string }

export function readSession(
  storage: Storage = sessionStorage,
  now = Date.now(),
): SessionData | null {
  try {
    const s = JSON.parse(storage.getItem(SESSION_KEY) ?? 'null') as SessionData | null
    if (s?.session && typeof s.expiresAt === 'number' && s.expiresAt > now && s.user) return s
  } catch {
    // corrupted entry: treat as absent
  }
  return null
}

export function clearSession(storage: Storage = sessionStorage) {
  storage.removeItem(SESSION_KEY)
}

function scrubUrl(loc: Location) {
  const q = new URLSearchParams(loc.search)
  for (const k of SCRUB_PARAMS) q.delete(k)
  const qs = q.toString()
  history.replaceState(null, '', `${loc.pathname}${qs ? `?${qs}` : ''}${loc.hash}`)
}

export async function bootstrapSession(
  loc: Location,
  storage: Storage,
  api: ApiFn,
): Promise<BootstrapResult> {
  applyUiParams(loc, storage)
  const token = new URLSearchParams(loc.search).get('token')
  if (token) {
    // Scrub before the (possibly slow) exchange so the token never lingers in the address bar.
    scrubUrl(loc)
    // A new token means a (possibly different) user: never fall back to the previous session.
    clearSession(storage)
    try {
      const data = await api<SessionData>('/api/auth/exchange', {
        method: 'POST',
        body: JSON.stringify({ token }),
      })
      storage.setItem(SESSION_KEY, JSON.stringify(data))
      return { user: data.user, role: data.user.role }
    } catch (e) {
      const code = (e as { code?: string }).code
      return code ? { error: 'EXCHANGE_FAILED', code } : { error: 'EXCHANGE_FAILED' }
    }
  }
  const existing = readSession(storage)
  if (existing) return { user: existing.user, role: existing.user.role }
  return { error: 'NO_TOKEN' }
}
