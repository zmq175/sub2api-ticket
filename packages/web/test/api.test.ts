import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api } from '../src/api'
import { SESSION_KEY } from '../src/session'

function mockFetch(status: number, body: unknown) {
  const f = vi.fn().mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  )
  vi.stubGlobal('fetch', f)
  return f
}

beforeEach(() => {
  sessionStorage.clear()
  window.happyDOM.setURL('http://localhost/')
})
afterEach(() => vi.unstubAllGlobals())

describe('api', () => {
  it('sends Authorization header and parses json', async () => {
    sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ session: 'tok', expiresAt: Date.now() + 1000, user: {} }),
    )
    const f = mockFetch(200, { ok: 1 })
    expect(await api('/api/me')).toEqual({ ok: 1 })
    const init = f.mock.calls[0]?.[1] as RequestInit
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok')
  })

  it('clears session and redirects on 401 SESSION_INVALID', async () => {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ session: 'tok', expiresAt: 1, user: {} }))
    mockFetch(401, { error: { code: 'SESSION_INVALID', message: 'no' } })
    await expect(api('/api/me')).rejects.toBeInstanceOf(ApiError)
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull()
    expect(window.location.pathname).toBe('/session-error')
  })

  it('maps a request timeout to NETWORK_TIMEOUT', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn((_u: string, init: RequestInit) => {
        return new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () =>
            rej(new DOMException('aborted', 'AbortError')),
          )
        })
      }),
    )
    const p = api('/api/me').catch((e) => e)
    await vi.advanceTimersByTimeAsync(15_001)
    expect(await p).toMatchObject({ status: 0, code: 'NETWORK_TIMEOUT' })
    vi.useRealTimers()
  })

  it('throws ApiError with code for other errors', async () => {
    mockFetch(409, { error: { code: 'TOO_MANY_OPEN', message: 'full' } })
    await expect(api('/api/tickets', { method: 'POST', body: '{}' })).rejects.toMatchObject({
      status: 409,
      code: 'TOO_MANY_OPEN',
      message: 'full',
    })
    expect(window.location.pathname).toBe('/')
  })
})

describe('public endpoints', () => {
  it('skip the bearer session and a 401 does not invalidate the session', async () => {
    const { api, setSessionInvalidHandler } = await import('../src/api')
    const { SESSION_KEY } = await import('../src/session')
    sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        session: 'sess',
        expiresAt: Date.now() + 100000,
        user: { id: 'u', email: 'a@b.c', username: 'a', role: 'user' },
      }),
    )
    const invalid = vi.fn()
    setSessionInvalidHandler(invalid)
    const f = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code: 'SESSION_INVALID', message: 'x' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', f)
    for (const path of ['/api/public/site', '/api/unsubscribe']) {
      await expect(api(path, { method: 'POST', body: '{}' })).rejects.toMatchObject({ status: 401 })
      const last = f.mock.calls.at(-1) as unknown[]
      const headers = (last[1] as RequestInit).headers as Headers
      expect(headers.get('Authorization')).toBeNull()
    }
    expect(invalid).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(SESSION_KEY)).not.toBeNull()
    vi.unstubAllGlobals()
  })
})

describe('link sessions closed while the page is open', () => {
  const scoped = (scope: unknown) =>
    JSON.stringify({
      session: 'sess',
      expiresAt: Date.now() + 100000,
      user: { id: 'u', email: 'a@b.c', username: 'a', role: 'user' },
      scope,
    })
  const reply403 = (code: string) =>
    vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code, message: 'x' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
    )

  it('LINKS_DISABLED on a link session goes to the session error page with the code', async () => {
    const { api, setSessionInvalidHandler } = await import('../src/api')
    const { SESSION_KEY } = await import('../src/session')
    sessionStorage.setItem(SESSION_KEY, scoped({ ticketNumber: 7 }))
    const invalid = vi.fn()
    setSessionInvalidHandler(invalid)
    vi.stubGlobal('fetch', reply403('LINKS_DISABLED'))
    await expect(api('/api/tickets/7')).rejects.toMatchObject({ code: 'LINKS_DISABLED' })
    expect(invalid).toHaveBeenCalledWith('LINKS_DISABLED')
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull()
    vi.unstubAllGlobals()
  })

  it('other 403s, ordinary sessions and the link exchange stay inline', async () => {
    const { api, setSessionInvalidHandler } = await import('../src/api')
    const { SESSION_KEY } = await import('../src/session')
    const invalid = vi.fn()
    setSessionInvalidHandler(invalid)
    sessionStorage.setItem(SESSION_KEY, scoped({ ticketNumber: 7 }))
    vi.stubGlobal('fetch', reply403('SCOPE_RESTRICTED'))
    await expect(api('/api/tickets/7/close', { method: 'POST' })).rejects.toMatchObject({
      code: 'SCOPE_RESTRICTED',
    })
    vi.stubGlobal('fetch', reply403('LINKS_DISABLED'))
    await expect(api('/api/auth/link', { method: 'POST', body: '{}' })).rejects.toMatchObject({
      code: 'LINKS_DISABLED',
    })
    sessionStorage.setItem(SESSION_KEY, scoped(undefined))
    await expect(api('/api/tickets/7')).rejects.toMatchObject({ code: 'LINKS_DISABLED' })
    expect(invalid).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(SESSION_KEY)).not.toBeNull()
    vi.unstubAllGlobals()
  })
})
