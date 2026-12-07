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

type SessionInvalidHandler = (code?: string) => void

let onSessionInvalid: SessionInvalidHandler = () => {
  history.replaceState(null, '', '/session-error')
  window.dispatchEvent(new PopStateEvent('popstate'))
}

/** The app replaces the default (History API) redirect with a router navigation. */
export function setSessionInvalidHandler(fn: SessionInvalidHandler) {
  onSessionInvalid = fn
}

/**
 * Shared by every transport (fetch and XHR): drop the dead session and send the user to the error
 * page. `code` says why when it is not a plain expiry (LINKS_DISABLED).
 */
export function notifySessionInvalid(code?: string) {
  clearSession()
  onSessionInvalid(code)
}

/**
 * A link session dies when an admin turns email links off (403 LINKS_DISABLED on any request);
 * revoking links answers 401 SESSION_INVALID like an expiry. The link exchange itself is reported
 * by the bootstrap, not here.
 */
function linksClosed(path: string, status: number, code: string): boolean {
  return (
    status === 403 &&
    code === 'LINKS_DISABLED' &&
    !path.startsWith('/api/auth/') &&
    !!readSession()?.scope
  )
}

/** Anonymous endpoints: no Bearer, and a 401 there says nothing about the user's session. */
const PUBLIC_PATHS = ['/api/public/', '/api/unsubscribe']
const isPublic = (path: string) => PUBLIC_PATHS.some((p) => path.startsWith(p))

/** Sends the request (Bearer unless public) and reads the body with `read`, under one timeout. */
async function send<B>(
  path: string,
  init: RequestInit,
  read: (res: Response) => Promise<B>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ res: Response; body: B }> {
  const headers = new Headers(init.headers)
  const s = isPublic(path) ? null : readSession()
  if (s) headers.set('Authorization', `Bearer ${s.session}`)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(path, { ...init, headers, signal: ctrl.signal })
    return { res, body: await read(res) }
  } catch {
    if (ctrl.signal.aborted) throw new ApiError(0, 'NETWORK_TIMEOUT', 'Request timed out')
    throw new ApiError(0, 'NETWORK_ERROR', 'Network error')
  } finally {
    clearTimeout(timer)
  }
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

/** Shared by every transport (fetch and XHR): signs the user out when the session is dead. */
export function checkSession(path: string, status: number, code: string) {
  if (status === 401 && code === 'SESSION_INVALID') notifySessionInvalid()
  else if (linksClosed(path, status, code)) notifySessionInvalid(code)
}

/** The error for a non-2xx response; a dead session also signs the user out. */
function failure(path: string, res: Response, text: string): ApiError {
  const err = (parseJson(text) as { error?: { code?: string; message?: string } } | null)?.error
  const code = err?.code ?? 'HTTP_ERROR'
  if (!isPublic(path)) checkSession(path, res.status, code)
  return new ApiError(res.status, code, err?.message ?? res.statusText)
}

export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const { res, body } = await send(path, init, (r) => r.text())
  if (!res.ok) throw failure(path, res, body)
  return parseJson(body) as T
}

/** Exports can take a while (up to 10,000 rows). */
const DOWNLOAD_TIMEOUT_MS = 60_000

/** `filename="x.csv"` or `filename*=UTF-8''x.csv` from a Content-Disposition header. */
function dispositionName(header: string | null): string | null {
  if (!header) return null
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header)
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim())
    } catch {
      // fall through to the plain parameter
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(header)
  return plain?.[1]?.trim() || null
}

/**
 * Downloads an authenticated file (CSV exports): the Bearer header rules out a plain link, so the
 * body is fetched as a blob and handed to the browser through a temporary object URL.
 */
export async function downloadFile(path: string, fallbackName: string): Promise<void> {
  const { res, body } = await send(
    path,
    {},
    (r): Promise<Blob | string> => (r.ok ? r.blob() : r.text()),
    DOWNLOAD_TIMEOUT_MS,
  )
  if (!res.ok || typeof body === 'string') throw failure(path, res, String(body))
  const url = URL.createObjectURL(body)
  const a = document.createElement('a')
  a.href = url
  a.download = dispositionName(res.headers.get('content-disposition')) ?? fallbackName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
