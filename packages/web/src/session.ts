import type { Role } from '@sub2api-ticket/shared'
import type { SessionData, SessionScope, SessionUser } from './types'
import { applyUiParams } from './ui'

export const SESSION_KEY = 'st_session'
const SCRUB_PARAMS = ['token', 'user_id', 'src_url', 'src_host']
const LINK_PATH = /^\/(?:agent\/)?t\/(\d+)\/?$/

export type ApiFn = <T>(path: string, init?: RequestInit) => Promise<T>
export type BootstrapResult =
  | { user: SessionUser; role: Role; scope?: SessionScope }
  | { error: 'NO_TOKEN' | 'EXCHANGE_FAILED'; code?: string }
  /** The stored session was an email-link session and has run out. */
  | { error: 'EXPIRED'; linkExpired: true }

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

/** A stored session that has run out and was scoped to one ticket (an email-link session). */
function expiredLinkSession(storage: Storage, now = Date.now()): boolean {
  try {
    const s = JSON.parse(storage.getItem(SESSION_KEY) ?? 'null') as SessionData | null
    return !!s?.scope && typeof s.expiresAt === 'number' && s.expiresAt <= now
  } catch {
    return false
  }
}

export function clearSession(storage: Storage = sessionStorage) {
  storage.removeItem(SESSION_KEY)
}

function scrubUrl(loc: Location, params: string[] = SCRUB_PARAMS) {
  const q = new URLSearchParams(loc.search)
  for (const k of params) q.delete(k)
  const qs = q.toString()
  history.replaceState(null, '', `${loc.pathname}${qs ? `?${qs}` : ''}${loc.hash}`)
}

function result(data: SessionData): BootstrapResult {
  return data.scope
    ? { user: data.user, role: data.user.role, scope: data.scope }
    : { user: data.user, role: data.user.role }
}

function remember(storage: Storage, data: SessionData): BootstrapResult {
  storage.setItem(SESSION_KEY, JSON.stringify(data))
  return result(data)
}

function failure(e: unknown): BootstrapResult {
  const code = (e as { code?: string }).code
  return code ? { error: 'EXCHANGE_FAILED', code } : { error: 'EXCHANGE_FAILED' }
}

export async function bootstrapSession(
  loc: Location,
  storage: Storage,
  api: ApiFn,
): Promise<BootstrapResult> {
  applyUiParams(loc, storage)
  const q = new URLSearchParams(loc.search)
  const token = q.get('token')
  if (token) {
    // Scrub before the (possibly slow) exchange so the token never lingers in the address bar.
    scrubUrl(loc)
    // A new token means a (possibly different) user: never fall back to the previous session.
    clearSession(storage)
    try {
      const data = await api<SessionData>('/api/auth/exchange', {
        method: 'POST',
        body: JSON.stringify({ token, lang: q.get('lang') ?? navigator.language }),
      })
      return remember(storage, data)
    } catch (e) {
      return failure(e)
    }
  }
  const link = LINK_PATH.exec(loc.pathname)
  const k = q.get('k')
  if (link && k) {
    // Same as the token: the access code must not linger in the address bar or history.
    scrubUrl(loc, ['k'])
    clearSession(storage)
    try {
      const data = await api<SessionData>('/api/auth/link', {
        method: 'POST',
        body: JSON.stringify({ number: Number(link[1]), k }),
      })
      return remember(storage, data)
    } catch (e) {
      return failure(e)
    }
  }
  const existing = readSession(storage)
  if (existing) return result(existing)
  if (expiredLinkSession(storage)) {
    clearSession(storage)
    return { error: 'EXPIRED', linkExpired: true }
  }
  return { error: 'NO_TOKEN' }
}
