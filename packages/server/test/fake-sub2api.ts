// No Node-only imports: this file is also used by the Cloudflare Workers tests.
export type FakeMode = 'ok' | 'timeout' | 'html' | '500' | 'redirect' | 'bigheader' | 'bigstream'

interface FakeUser {
  id: number
  email: string
  role: string
  status: string
}

export function createFakeSub2api() {
  const users = new Map<string, FakeUser>()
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

  return {
    addUser(u: { token: string; id: number; email: string; role?: string; status?: string }) {
      users.set(u.token, {
        id: u.id,
        email: u.email,
        role: u.role ?? 'user',
        status: u.status ?? 'active',
      })
    },
    mode(m: FakeMode) {
      current = m
    },
    calls,
    fetch: fakeFetch,
  }
}

export type FakeSub2api = ReturnType<typeof createFakeSub2api>
