import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { auth, markSessionExpired } from '../src/auth'
import LinkSessionBanner from '../src/components/LinkSessionBanner.vue'
import { i18n } from '../src/i18n'
import SessionError from '../src/pages/SessionError.vue'
import { createAppRouter } from '../src/router'
import { bootstrapSession, SESSION_KEY } from '../src/session'

// The redirect test checks paths only. Navigating to /t/7 or /agent/t/7 resolves the route's lazy
// component, and loading the real ticket page compiles its whole component tree (about 0.9 s on
// its own, over the 5 s test timeout when the server and web suites run in parallel).
vi.mock('../src/pages/TicketDetail.vue', () => ({ default: { render: () => null } }))

const user = { id: 'u1', email: 'a@b.c', username: 'alice', role: 'user' }
const linkResult = {
  session: 'sess',
  expiresAt: Date.now() + 3600_000,
  user,
  scope: { ticketNumber: 7 },
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const setUrl = (p: string) => window.happyDOM.setURL(`http://localhost${p}`)

beforeEach(() => {
  sessionStorage.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
  auth.user = null
  auth.role = 'user'
  auth.scope = null
  auth.error = null
  auth.code = null
  auth.linkExpired = false
})

describe('link entry', () => {
  it('link entry strips k and exchanges', async () => {
    setUrl('/t/7?k=abcdefghijkl&lang=en')
    let seen = ''
    const api = vi.fn().mockImplementation(async () => {
      seen = window.location.search
      return linkResult
    })
    const res = await bootstrapSession(window.location, sessionStorage, api)
    expect(seen).toBe('?lang=en')
    expect(api).toHaveBeenCalledWith('/api/auth/link', {
      method: 'POST',
      body: JSON.stringify({ number: 7, k: 'abcdefghijkl' }),
    })
    expect(res).toEqual({ user, role: 'user', scope: { ticketNumber: 7 } })
    expect(JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? 'null').scope).toEqual({
      ticketNumber: 7,
    })
  })

  it('works for the agent path and reports link errors', async () => {
    setUrl('/agent/t/12?k=abcdefghijkl')
    const api = vi.fn().mockRejectedValue(Object.assign(new Error('x'), { code: 'LINK_EXPIRED' }))
    const res = await bootstrapSession(window.location, sessionStorage, api)
    expect(api.mock.calls[0]?.[1]).toMatchObject({
      body: JSON.stringify({ number: 12, k: 'abcdefghijkl' }),
    })
    expect(res).toEqual({ error: 'EXCHANGE_FAILED', code: 'LINK_EXPIRED' })
    expect(window.location.search).toBe('')
  })

  it('ignores k on other paths and when a token is present', async () => {
    setUrl('/?k=abcdefghijkl')
    const api = vi.fn()
    expect(await bootstrapSession(window.location, sessionStorage, api)).toEqual({
      error: 'NO_TOKEN',
    })
    expect(api).not.toHaveBeenCalled()
    setUrl('/t/7?token=tt&k=abcdefghijkl')
    api.mockResolvedValue({ ...linkResult, scope: undefined })
    await bootstrapSession(window.location, sessionStorage, api)
    expect(api.mock.calls[0]?.[0]).toBe('/api/auth/exchange')
  })

  it('sends lang on token exchange (URL param, else navigator.language)', async () => {
    setUrl('/?token=abc&lang=zh-CN')
    const api = vi.fn().mockResolvedValue(linkResult)
    await bootstrapSession(window.location, sessionStorage, api)
    expect(JSON.parse(api.mock.calls[0]?.[1].body)).toEqual({ token: 'abc', lang: 'zh-CN' })
    sessionStorage.clear()
    setUrl('/?token=abc')
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-US')
    await bootstrapSession(window.location, sessionStorage, api)
    expect(JSON.parse(api.mock.calls[1]?.[1].body)).toEqual({ token: 'abc', lang: 'en-US' })
    vi.restoreAllMocks()
  })
})

describe('scoped session', () => {
  it('scoped session redirects every other route to its ticket', async () => {
    setUrl('/')
    auth.user = { ...user, role: 'user' } as never
    auth.scope = { ticketNumber: 7 }
    const r = createAppRouter()
    await r.push('/new')
    expect(r.currentRoute.value.path).toBe('/t/7')
    await r.push('/t/8')
    expect(r.currentRoute.value.path).toBe('/t/7')
    await r.push('/admin/team')
    expect(r.currentRoute.value.path).toBe('/t/7')
    auth.role = 'agent'
    await r.push('/')
    expect(r.currentRoute.value.path).toBe('/agent/t/7')
    await r.push('/agent/t/7')
    expect(r.currentRoute.value.path).toBe('/agent/t/7')
  })

  it('banner shows the site name and an open-in-site link', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(json({ siteName: 'Acme', openInSiteUrl: 'https://acme.test/' })),
    )
    const w = mount(LinkSessionBanner, { global: { plugins: [i18n] } })
    await flushPromises()
    const a = w.get('a[data-test="open-in-site"]')
    expect(a.attributes('href')).toBe('https://acme.test/')
    expect(a.text()).toContain('Acme')
  })
})

describe('link errors', () => {
  it.each(['LINKS_DISABLED', 'LINK_INVALID', 'LINK_EXPIRED'])(
    'link errors show open-in-site button (%s)',
    async (code) => {
      auth.error = 'EXCHANGE_FAILED'
      auth.code = code
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(json({ siteName: 'Acme', openInSiteUrl: 'https://acme.test/' })),
      )
      const w = mount(SessionError, { global: { plugins: [i18n] } })
      await flushPromises()
      expect(w.text()).toContain(i18n.global.t(`errors.${code}`))
      expect(w.get('a[data-test="open-in-site"]').attributes('href')).toBe('https://acme.test/')
    },
  )
})

describe('expired sessions', () => {
  const site = () =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(json({ siteName: 'Acme', openInSiteUrl: 'https://acme.test/' })),
    )

  it('an expired link session says the mail link expired and offers open-in-site', async () => {
    auth.user = user as never
    auth.scope = { ticketNumber: 7 }
    markSessionExpired()
    expect(auth).toMatchObject({ user: null, scope: null, error: 'EXPIRED', linkExpired: true })
    site()
    const w = mount(SessionError, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.text()).toContain(i18n.global.t('link.expiredTitle'))
    expect(w.text()).toContain(i18n.global.t('link.expiredHint'))
    expect(w.text()).not.toContain(i18n.global.t('session.expiredHint'))
    expect(w.get('a[data-test="open-in-site"]').attributes('href')).toBe('https://acme.test/')
  })

  it('links turned off while a link page is open show the link error, not an inline one', async () => {
    auth.user = user as never
    auth.scope = { ticketNumber: 7 }
    markSessionExpired('LINKS_DISABLED')
    expect(auth).toMatchObject({
      user: null,
      scope: null,
      code: 'LINKS_DISABLED',
      linkExpired: true,
    })
    site()
    const w = mount(SessionError, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.text()).toContain(i18n.global.t('link.errorTitle'))
    expect(w.text()).toContain(i18n.global.t('errors.LINKS_DISABLED'))
    expect(w.get('a[data-test="open-in-site"]').attributes('href')).toBe('https://acme.test/')
  })

  it('an ordinary session still says to refresh the parent page', async () => {
    auth.user = user as never
    markSessionExpired()
    expect(auth.linkExpired).toBe(false)
    site()
    const w = mount(SessionError, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.text()).toContain(i18n.global.t('session.expiredHint'))
    expect(w.find('a[data-test="open-in-site"]').exists()).toBe(false)
  })

  it('reopening the tab after a link session expired is reported as an expired link', async () => {
    setUrl('/t/7')
    const api = vi.fn()
    sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ ...linkResult, expiresAt: Date.now() - 1000 }),
    )
    expect(await bootstrapSession(window.location, sessionStorage, api)).toEqual({
      error: 'EXPIRED',
      linkExpired: true,
    })
    sessionStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ ...linkResult, scope: undefined, expiresAt: Date.now() - 1000 }),
    )
    expect(await bootstrapSession(window.location, sessionStorage, api)).toEqual({
      error: 'NO_TOKEN',
    })
    expect(api).not.toHaveBeenCalled()
  })
})
