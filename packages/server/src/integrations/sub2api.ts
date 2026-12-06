import { AppError } from '../errors'

export type Sub2apiProfile = {
  id: number
  email: string
  username: string
  role: string
  status: string
}

const unavailable = () => new AppError(502, 'SUB2API_UNAVAILABLE', 'sub2api is unavailable')
const invalid = () => new AppError(401, 'SUB2API_TOKEN_INVALID', 'sub2api token is invalid')

/**
 * Validates a sub2api login token by fetching the user's profile.
 * The token is only ever placed in the outgoing Authorization header; no error carries it.
 */
export async function fetchProfile(
  baseUrl: string,
  token: string,
  fetchImpl: typeof fetch,
  timeoutMs = 5000,
): Promise<Sub2apiProfile> {
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort()
      reject(unavailable())
    }, timeoutMs)
  })
  try {
    const work = (async () => {
      let res: Response
      try {
        res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/api/v1/user/profile`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          redirect: 'manual', // never follow: identity must come only from SUB2API_BASE_URL
          signal: ctrl.signal,
        })
      } catch {
        throw unavailable()
      }
      if (res.status === 401 || res.status === 403) throw invalid()
      // 3xx, opaqueredirect (status 0, ok=false) and 5xx all land here.
      if (res.status >= 500 || !res.ok) throw unavailable()
      let body: unknown
      try {
        body = await res.json()
      } catch {
        throw unavailable()
      }
      return parseProfile(body)
    })()
    // Whichever settles first; the loser's rejection is swallowed.
    work.catch(() => {})
    return await Promise.race([work, timedOut])
  } finally {
    clearTimeout(timer)
  }
}

function parseProfile(body: unknown): Sub2apiProfile {
  if (typeof body !== 'object' || body === null) throw unavailable()
  const env = body as { code?: unknown; data?: unknown }
  if (typeof env.code !== 'number') throw unavailable()
  if (env.code !== 0) throw invalid()
  const d = env.data as Record<string, unknown> | null | undefined
  if (
    !d ||
    typeof d.id !== 'number' ||
    typeof d.email !== 'string' ||
    typeof d.role !== 'string' ||
    typeof d.status !== 'string'
  ) {
    throw unavailable()
  }
  return {
    id: d.id,
    email: d.email,
    username: typeof d.username === 'string' ? d.username : '',
    role: d.role,
    status: d.status,
  }
}
