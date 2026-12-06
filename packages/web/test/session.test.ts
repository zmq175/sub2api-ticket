import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bootstrapSession, SESSION_KEY } from '../src/session'
import { ui } from '../src/ui'

const user = { id: 'u1', email: 'a@b.c', username: 'alice', role: 'user' }
const exchangeResult = { session: 'sess', expiresAt: Date.now() + 3600_000, user }

function setUrl(path: string) {
  window.happyDOM.setURL(`http://localhost${path}`)
}

beforeEach(() => {
  sessionStorage.clear()
  document.documentElement.classList.remove('dark')
})

describe('bootstrapSession', () => {
  it('exchanges token and scrubs URL', async () => {
    setUrl('/?user_id=1&token=abc&theme=dark&lang=zh&ui_mode=embedded&src_host=x')
    const api = vi.fn().mockResolvedValue(exchangeResult)
    const res = await bootstrapSession(window.location, sessionStorage, api)
    expect(res).toEqual({ user, role: 'user' })
    expect(api).toHaveBeenCalledWith('/api/auth/exchange', {
      method: 'POST',
      body: JSON.stringify({ token: 'abc', lang: 'zh' }),
    })
    expect(window.location.pathname + window.location.search).toBe(
      '/?theme=dark&lang=zh&ui_mode=embedded',
    )
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null')).toEqual(exchangeResult)
  })

  it('scrubs token even when exchange fails', async () => {
    setUrl('/?token=bad&src_url=http%3A%2F%2Fx&user_id=2&lang=en')
    const api = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('x'), { code: 'SUB2API_TOKEN_INVALID' }))
    const res = await bootstrapSession(window.location, sessionStorage, api)
    expect(res).toEqual({ error: 'EXCHANGE_FAILED', code: 'SUB2API_TOKEN_INVALID' })
    expect(window.location.search).toBe('?lang=en')
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull()
  })

  it("drops a previous user's session before exchanging a new token", async () => {
    const other = { ...exchangeResult, session: 'other-sess', user: { ...user, id: 'u2' } }
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(other))
    setUrl('/?user_id=1&token=new')
    let storedDuringExchange: string | null = 'unset'
    const api = vi.fn().mockImplementation(async () => {
      storedDuringExchange = sessionStorage.getItem(SESSION_KEY)
      throw Object.assign(new Error('x'), { code: 'SUB2API_UNAVAILABLE' })
    })
    const res = await bootstrapSession(window.location, sessionStorage, api)
    expect(storedDuringExchange).toBeNull()
    expect(res).toEqual({ error: 'EXCHANGE_FAILED', code: 'SUB2API_UNAVAILABLE' })
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull()
  })

  it('scrubs the URL before the exchange request is awaited', async () => {
    setUrl('/?user_id=1&token=abc&theme=dark&src_host=x&src_url=y')
    let seen = ''
    const api = vi.fn().mockImplementation(async () => {
      seen = window.location.search
      return exchangeResult
    })
    await bootstrapSession(window.location, sessionStorage, api)
    expect(seen).toBe('?theme=dark')
  })

  it('falls back to the browser language when no lang param or saved preference', async () => {
    setUrl('/')
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN')
    await bootstrapSession(window.location, sessionStorage, vi.fn())
    expect(ui.locale).toBe('zh-CN')
    vi.restoreAllMocks()
  })

  it('reuses unexpired session without token', async () => {
    setUrl('/?theme=light')
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(exchangeResult))
    const api = vi.fn()
    const res = await bootstrapSession(window.location, sessionStorage, api)
    expect(res).toEqual({ user, role: 'user' })
    expect(api).not.toHaveBeenCalled()
  })

  it('ignores expired session', async () => {
    setUrl('/')
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ ...exchangeResult, expiresAt: 1 }))
    const res = await bootstrapSession(window.location, sessionStorage, vi.fn())
    expect(res).toEqual({ error: 'NO_TOKEN' })
  })

  it('NO_TOKEN when nothing available', async () => {
    setUrl('/')
    const res = await bootstrapSession(window.location, sessionStorage, vi.fn())
    expect(res).toEqual({ error: 'NO_TOKEN' })
  })
})
