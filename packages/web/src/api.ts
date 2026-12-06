import { clearSession, readSession } from './session'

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

export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  const s = readSession()
  if (s) headers.set('Authorization', `Bearer ${s.session}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  let res: Response
  try {
    res = await fetch(path, { ...init, headers })
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'Network error')
  }
  const text = await res.text()
  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string } } | null)?.error
    const code = err?.code ?? 'HTTP_ERROR'
    if (res.status === 401 && code === 'SESSION_INVALID') {
      clearSession()
      onSessionInvalid()
    }
    throw new ApiError(res.status, code, err?.message ?? res.statusText)
  }
  return json as T
}
