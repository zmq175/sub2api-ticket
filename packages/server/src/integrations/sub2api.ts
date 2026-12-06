import { AppError } from '../errors'

export type Sub2apiProfile = {
  id: number
  email: string
  username: string
  role: string
  status: string
}

const MAX_BODY_BYTES = 1024 * 1024
const MAX_PG_INT = 2147483647

/** 502 that also carries a log-safe failure kind / upstream HTTP status (never sent to clients). */
export class Sub2apiUnavailableError extends AppError {
  constructor(
    readonly kind: string,
    readonly upstreamStatus?: number,
  ) {
    super(502, 'SUB2API_UNAVAILABLE', 'sub2api is unavailable')
  }
}

const unavailable = (kind: string, upstreamStatus?: number) =>
  new Sub2apiUnavailableError(kind, upstreamStatus)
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
      reject(unavailable('timeout'))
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
        throw unavailable('network')
      }
      if (res.status === 401 || res.status === 403) throw invalid()
      // 3xx, opaqueredirect (status 0, ok=false) and 5xx all land here.
      if (res.status >= 500 || !res.ok) throw unavailable('bad_status', res.status)
      const declared = Number(res.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        await res.body?.cancel().catch(() => {})
        throw unavailable('body_too_large', res.status)
      }
      let body: unknown
      try {
        body = JSON.parse(await readCapped(res))
      } catch (err) {
        if (err instanceof Sub2apiUnavailableError) throw err
        throw unavailable('bad_json', res.status)
      }
      return parseProfile(body, res.status)
    })()
    // Whichever settles first; the loser's rejection is swallowed.
    work.catch(() => {})
    return await Promise.race([work, timedOut])
  } finally {
    clearTimeout(timer)
  }
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {})
      throw unavailable('body_too_large', res.status)
    }
    chunks.push(value)
  }
  const all = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    all.set(c, off)
    off += c.byteLength
  }
  return new TextDecoder().decode(all)
}

function parseProfile(body: unknown, status: number): Sub2apiProfile {
  if (typeof body !== 'object' || body === null) throw unavailable('bad_shape', status)
  const env = body as { code?: unknown; data?: unknown }
  if (typeof env.code !== 'number') throw unavailable('bad_shape', status)
  if (env.code !== 0) throw invalid()
  const d = env.data as Record<string, unknown> | null | undefined
  if (
    !d ||
    typeof d.id !== 'number' ||
    !Number.isSafeInteger(d.id) ||
    d.id < 1 ||
    d.id > MAX_PG_INT ||
    typeof d.email !== 'string' ||
    typeof d.role !== 'string' ||
    typeof d.status !== 'string'
  ) {
    throw unavailable('bad_shape', status)
  }
  return {
    id: d.id,
    email: d.email,
    username: typeof d.username === 'string' ? d.username : '',
    role: d.role,
    status: d.status,
  }
}
