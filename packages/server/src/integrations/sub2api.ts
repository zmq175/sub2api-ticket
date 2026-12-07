import type { Sub2apiCheckDto } from '@sub2api-ticket/shared'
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
  const { status, body } = await getJson(
    `${trimBase(baseUrl)}/api/v1/user/profile`,
    { Authorization: `Bearer ${token}` },
    fetchImpl,
    timeoutMs,
    invalid,
  )
  return parseProfile(body, status)
}

const trimBase = (baseUrl: string) => baseUrl.replace(/\/+$/, '')

/**
 * GET of a sub2api JSON document: never follows redirects, 5 s by default, body capped at 1 MiB.
 * 401/403 throw `onAuthFailure(status)`; every other failure is a Sub2apiUnavailableError whose
 * `kind` is log-safe (the request headers never reach an error).
 */
async function getJson(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  onAuthFailure: (status: number) => Error,
): Promise<{ status: number; body: unknown }> {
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
        res = await fetchImpl(url, {
          method: 'GET',
          headers: { ...headers, Accept: 'application/json' },
          redirect: 'manual', // never follow: answers must come only from SUB2API_BASE_URL
          signal: ctrl.signal,
        })
      } catch {
        throw unavailable('network')
      }
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => {})
        throw onAuthFailure(res.status)
      }
      // 3xx, opaqueredirect (status 0, ok=false), 4xx and 5xx all land here.
      if (res.status >= 500 || !res.ok) {
        await res.body?.cancel().catch(() => {})
        throw unavailable('bad_status', res.status)
      }
      const declared = Number(res.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        await res.body?.cancel().catch(() => {})
        throw unavailable('body_too_large', res.status)
      }
      try {
        return { status: res.status, body: JSON.parse(await readCapped(res)) as unknown }
      } catch (err) {
        if (err instanceof Sub2apiUnavailableError) throw err
        throw unavailable('bad_json', res.status)
      }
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

// --- Admin API (optional requester context) ------------------------------------------------
// Verified against the sub2api source (Wei-Shaw/sub2api); see the P4 Task 9 report for the
// file/line citations. Admin routes live under /api/v1/admin and accept the admin API key in
// `x-api-key`; answers use the same `{ code: 0, message, data }` envelope as the profile.

/** `GET /api/v1/admin/users/:id`: the fields the ticket desk shows. Absent → null. */
export interface Sub2apiAdminUser {
  /** USD. A scoped admin key without `users.balance.read` gets no balance. */
  balance: number | null
  /** Group IDs the user is granted (`allowed_groups`); null when not reported. */
  allowedGroups: number[] | null
  /** Last API use (RFC 3339), null if never or not reported. */
  lastUsedAt: string | null
}

/** `GET /api/v1/admin/usage/stats?user_id=…&period=week`: the last 7 days. */
export interface Sub2apiUsageStats {
  totalRequests: number | null
  totalTokens: number | null
  /** USD after group rate multipliers (what the user is charged). */
  totalActualCost: number | null
}

async function adminGet(
  baseUrl: string,
  apiKey: string,
  pathAndQuery: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<unknown> {
  const { status, body } = await getJson(
    `${trimBase(baseUrl)}/api/v1/admin${pathAndQuery}`,
    { 'x-api-key': apiKey },
    fetchImpl,
    timeoutMs,
    (s) => unavailable('admin_key_rejected', s),
  )
  const env = (typeof body === 'object' && body !== null ? body : {}) as {
    code?: unknown
    data?: unknown
  }
  if (env.code !== 0) throw unavailable('bad_shape', status)
  return env.data
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const record = (v: unknown): Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw unavailable('bad_shape')
  return v as Record<string, unknown>
}

export async function fetchAdminUser(
  baseUrl: string,
  apiKey: string,
  userId: number,
  fetchImpl: typeof fetch,
  timeoutMs = 5000,
): Promise<Sub2apiAdminUser> {
  const d = record(await adminGet(baseUrl, apiKey, `/users/${userId}`, fetchImpl, timeoutMs))
  const groups = d.allowed_groups
  return {
    balance: num(d.balance),
    // Go encodes an empty list as null; a scoped key without `groups.read` omits the field.
    allowedGroups: Array.isArray(groups)
      ? groups.filter((g): g is number => Number.isSafeInteger(g))
      : groups === null
        ? []
        : null,
    lastUsedAt: typeof d.last_used_at === 'string' ? d.last_used_at : null,
  }
}

/** `GET /api/v1/admin/groups/all` (active groups) as id → name. */
export async function fetchAdminGroupNames(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs = 5000,
): Promise<Map<number, string>> {
  const data = await adminGet(baseUrl, apiKey, '/groups/all', fetchImpl, timeoutMs)
  if (!Array.isArray(data)) throw unavailable('bad_shape')
  const out = new Map<number, string>()
  for (const g of data) {
    const r = g as { id?: unknown; name?: unknown } | null
    if (r && Number.isSafeInteger(r.id) && typeof r.name === 'string') {
      out.set(r.id as number, r.name)
    }
  }
  return out
}

export async function fetchAdminUsageWeek(
  baseUrl: string,
  apiKey: string,
  userId: number,
  fetchImpl: typeof fetch,
  timeoutMs = 5000,
): Promise<Sub2apiUsageStats> {
  // user_id is always set: without it sub2api answers site-wide totals.
  const q = new URLSearchParams({ user_id: String(userId), period: 'week' })
  const d = record(await adminGet(baseUrl, apiKey, `/usage/stats?${q}`, fetchImpl, timeoutMs))
  return {
    totalRequests: num(d.total_requests),
    totalTokens: num(d.total_tokens),
    totalActualCost: num(d.total_actual_cost),
  }
}

// --- Connectivity check (general settings) ---------------------------------------------------

/**
 * Is `{SUB2API_BASE_URL}/` answering? Any HTTP response counts as reachable (a redirect is
 * reported, not followed); a network error or no answer within `timeoutMs` is not. Sends no
 * credentials.
 */
export async function checkSub2api(
  deps: { env: { SUB2API_BASE_URL: string }; fetch: typeof fetch },
  timeoutMs = 5000,
): Promise<Sub2apiCheckDto> {
  const started = performance.now()
  const elapsed = () => Math.max(0, Math.round(performance.now() - started))
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timeout')
      ctrl.abort()
    }, timeoutMs)
  })
  try {
    const probe = deps
      .fetch(`${trimBase(deps.env.SUB2API_BASE_URL)}/`, {
        method: 'GET',
        redirect: 'manual',
        signal: ctrl.signal,
      })
      .then(
        async (res) => {
          await res.body?.cancel().catch(() => {})
          return res
        },
        () => 'unreachable' as const,
      )
    const outcome = await Promise.race([probe, timedOut])
    if (typeof outcome === 'string') {
      return { ok: false, status: null, latencyMs: elapsed(), error: outcome }
    }
    // An opaque redirect (status 0) is still an answer from the server.
    return { ok: true, status: outcome.status || null, latencyMs: elapsed() }
  } finally {
    clearTimeout(timer)
  }
}
