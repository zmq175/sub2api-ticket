// No Node-only imports: this file is also used by the Cloudflare Workers tests.
export type FakeMode = 'ok' | 'timeout' | 'html' | '500' | 'redirect' | 'bigheader' | 'bigstream'

interface FakeUser {
  id: number
  email: string
  role: string
  status: string
}

/** What `GET /api/v1/admin/users/:id` reports beyond the profile (see task-9-report.md). */
interface FakeAdminUser {
  id: number
  balance: number
  allowedGroups: number[] | null
  lastUsedAt: string | null
}

/** `GET /api/v1/admin/usage/stats` (subset of sub2api's UsageStats). */
interface FakeUsage {
  total_requests: number
  total_tokens: number
  total_actual_cost: number
}

export function createFakeSub2api() {
  const users = new Map<string, FakeUser>()
  const adminUsers = new Map<number, FakeAdminUser>()
  const groups: { id: number; name: string }[] = []
  const usage = new Map<number, FakeUsage>()
  let adminKey: string | null = null
  let current: FakeMode = 'ok'
  const calls: Request[] = []

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    calls.push(req)
    if (current === 'timeout') {
      // Never settles on its own; rejects only if the caller aborts.
      return new Promise<Response>((_, reject) => {
        const abort = () => reject(new DOMException('aborted', 'AbortError'))
        if (req.signal.aborted) abort()
        else req.signal.addEventListener('abort', abort, { once: true })
      })
    }
    if (current === 'html') {
      return new Response('<html><body>Cloudflare error</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }
    if (current === 'redirect') {
      // Like a real server: answers 302; a follow-capable client would then call the other origin.
      return new Response(null, { status: 302, headers: { location: 'https://evil.test/profile' } })
    }
    if (current === 'bigheader') {
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024) },
      })
    }
    if (current === 'bigstream') {
      // No content-length: an endless body the client must cut off itself.
      const chunk = new Uint8Array(64 * 1024).fill(32)
      return new Response(
        new ReadableStream({
          pull(ctrl) {
            ctrl.enqueue(chunk)
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (current === '500') return json(500, { code: 500, message: 'boom' })
    const url = new URL(req.url)
    if (url.pathname === '/') {
      // The sub2api web UI.
      return new Response('<!doctype html><title>sub2api</title>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }
    if (url.pathname.startsWith('/api/v1/admin/')) return admin(req, url)
    if (url.pathname !== '/api/v1/user/profile') {
      return json(404, { code: 404, message: 'not found' })
    }
    const auth = req.headers.get('authorization') ?? ''
    const user = users.get(auth.replace(/^Bearer\s+/, ''))
    if (!user) return json(401, { code: 401, message: 'invalid token' })
    return json(200, {
      code: 0,
      message: 'success',
      data: {
        id: user.id,
        email: user.email,
        username: user.email.split('@')[0],
        role: user.role,
        status: user.status,
      },
    })
  }) as typeof fetch

  /** Admin API: `x-api-key` auth and the `{ code, message, data }` envelope, as in sub2api. */
  const admin = (req: Request, url: URL): Response => {
    const key = req.headers.get('x-api-key')
    if (!adminKey || key !== adminKey) {
      return json(401, { code: 401, message: 'Invalid admin API key', reason: 'INVALID_ADMIN_KEY' })
    }
    const ok = (data: unknown) => json(200, { code: 0, message: 'success', data })
    const userMatch = /^\/api\/v1\/admin\/users\/(\d+)$/.exec(url.pathname)
    if (userMatch) {
      const id = Number(userMatch[1])
      const a = adminUsers.get(id)
      const profile = [...users.values()].find((u) => u.id === id)
      if (!a) return json(404, { code: 404, message: 'user not found', reason: 'USER_NOT_FOUND' })
      return ok({
        id,
        email: profile?.email ?? `user${id}@x.com`,
        username: '',
        role: profile?.role ?? 'user',
        balance: a.balance,
        frozen_balance: 0,
        concurrency: 5,
        status: profile?.status ?? 'active',
        allowed_groups: a.allowedGroups,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        total_recharged: 100,
        rpm_limit: 0,
        notes: 'internal admin note',
        last_used_at: a.lastUsedAt,
        restrict_public_groups: false,
      })
    }
    if (url.pathname === '/api/v1/admin/groups/all') return ok(groups)
    if (url.pathname === '/api/v1/admin/usage/stats') {
      // Without user_id sub2api answers site-wide totals: never acceptable for one requester.
      const userId = Number(url.searchParams.get('user_id'))
      if (!userId) return ok({ total_requests: 999_999, total_tokens: 0, total_actual_cost: 0 })
      const u = usage.get(userId) ?? { total_requests: 0, total_tokens: 0, total_actual_cost: 0 }
      return ok({ ...u, total_input_tokens: 0, total_output_tokens: 0, total_cost: 0 })
    }
    return json(404, { code: 404, message: 'not found' })
  }

  return {
    addUser(u: { token: string; id: number; email: string; role?: string; status?: string }) {
      users.set(u.token, {
        id: u.id,
        email: u.email,
        role: u.role ?? 'user',
        status: u.status ?? 'active',
      })
    },
    /** The admin API key sub2api accepts (`x-api-key`); null means none is configured. */
    setAdminKey(k: string | null) {
      adminKey = k
    },
    addAdminUser(u: {
      id: number
      balance: number
      allowedGroups?: number[] | null
      lastUsedAt?: string | null
    }) {
      adminUsers.set(u.id, {
        id: u.id,
        balance: u.balance,
        allowedGroups: u.allowedGroups ?? null,
        lastUsedAt: u.lastUsedAt ?? null,
      })
    },
    addGroup(g: { id: number; name: string }) {
      groups.push(g)
    },
    setUsage(userId: number, u: FakeUsage) {
      usage.set(userId, u)
    },
    mode(m: FakeMode) {
      current = m
    },
    calls,
    fetch: fakeFetch,
  }
}

export type FakeSub2api = ReturnType<typeof createFakeSub2api>
