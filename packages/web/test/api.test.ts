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
