import { clearSession, readSession } from './session'

const REQUEST_TIMEOUT_MS = 15_000

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

let onSessionInvalid: () => void = () => {
  history.replaceState(null, '', '/session-error')
  window.dispatchEvent(new PopStateEvent('popstate'))
}

/** The app replaces the default (History API) redirect with a router navigation. */
export function setSessionInvalidHandler(fn: () => void) {
  onSessionInvalid = fn
}

/** Shared by every transport (fetch and XHR): drop the dead session and send the user to the error page. */
export function notifySessionInvalid() {
  clearSession()
  onSessionInvalid()
}

/** Anonymous endpoints: no Bearer, and a 401 there says nothing about the user's session. */
const PUBLIC_PATHS = ['/api/public/', '/api/unsubscribe']
const isPublic = (path: string) => PUBLIC_PATHS.some((p) => path.startsWith(p))

export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  const publicCall = isPublic(path)
  const s = publicCall ? null : readSession()
  if (s) headers.set('Authorization', `Bearer ${s.session}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  let res: Response
  let text: string
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS)
  try {
    res = await fetch(path, { ...init, headers, signal: ctrl.signal })
    text = await res.text()
  } catch {
    if (ctrl.signal.aborted) throw new ApiError(0, 'NETWORK_TIMEOUT', 'Request timed out')
    throw new ApiError(0, 'NETWORK_ERROR', 'Network error')
  } finally {
    clearTimeout(timer)
  }
  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string } } | null)?.error
    const code = err?.code ?? 'HTTP_ERROR'
    if (!publicCall && res.status === 401 && code === 'SESSION_INVALID') {
      notifySessionInvalid()
    }
    throw new ApiError(res.status, code, err?.message ?? res.statusText)
  }
  return json as T
}
