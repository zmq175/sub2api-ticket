import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAttachmentConfigCache } from '../src/attachments'
import { auth } from '../src/auth'
import { categories, loadCategories } from '../src/categories'
import { i18n } from '../src/i18n'
import NewTicket from '../src/pages/NewTicket.vue'
import { loadPublicSite, publicSite } from '../src/site'
import { resetTurnstileLoader, type TurnstileOptions } from '../src/turnstile'

const nav = vi.hoisted(() => ({
  route: { path: '/new', params: {}, query: {} as Record<string, string> },
  push: vi.fn(),
}))
vi.mock('vue-router', () => ({ useRoute: () => nav.route, useRouter: () => ({ push: nav.push }) }))

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const siteInfo = (turnstileSiteKey: string | null) => ({
  siteName: 'S',
  openInSiteUrl: 'https://x',
  logoUrl: null,
  primaryColor: '#2563eb',
  defaultLocale: 'zh',
  turnstileSiteKey,
})

let siteKey: string | null
let createResponse: () => Response
let fetchMock: ReturnType<typeof vi.fn>

/**
 * Script tags the loader adds to <head>. They are diverted into a detached holder: happy-dom would
 * otherwise try (and refuse) to load the real file; the test fires `load` / `error` itself.
 */
let holder: HTMLElement
const scripts = () =>
  [...holder.querySelectorAll('script')].filter((s) =>
    s.src.startsWith('https://challenges.cloudflare.com/turnstile/v0/api.js'),
  )

/** Fake `window.turnstile`, installed when the test "loads" the script. */
function fakeTurnstile() {
  const t = {
    opts: null as TurnstileOptions | null,
    render: vi.fn((_el: HTMLElement, o: TurnstileOptions) => {
      t.opts = o
      return 'w1'
    }),
    reset: vi.fn(),
    remove: vi.fn(),
  }
  return t
}
async function finishScriptLoad(t: ReturnType<typeof fakeTurnstile>) {
  window.turnstile = t
  scripts()[0]?.dispatchEvent(new Event('load'))
  await flushPromises()
}

async function render() {
  await loadPublicSite(true)
  await loadCategories(true)
  const w = mount(NewTicket, {
    global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } },
    attachTo: document.body,
  })
  await flushPromises()
  return w
}
async function fill(w: Awaited<ReturnType<typeof render>>) {
  await w.get('[data-test="subject"]').setValue('Subject')
  await w.get('textarea').setValue('Body')
}
const submitButton = (w: Awaited<ReturnType<typeof render>>) =>
  w.get('button.btn-primary').element as HTMLButtonElement
const createCalls = () =>
  fetchMock.mock.calls.filter(
    (c) => c[0] === '/api/tickets' && (c[1] as RequestInit)?.method === 'POST',
  )

beforeEach(() => {
  i18n.global.locale.value = 'zh-CN'
  auth.role = 'user'
  categories.value = []
  nav.route.query = {}
  nav.push.mockReset()
  siteKey = null
  createResponse = () => json({ number: 9 })
  resetAttachmentConfigCache()
  resetTurnstileLoader()
  window.turnstile = undefined
  holder = document.createElement('div')
  const append = document.head.appendChild.bind(document.head)
  vi.spyOn(document.head, 'appendChild').mockImplementation(
    <T extends Node>(node: T): T =>
      node instanceof HTMLScriptElement ? holder.appendChild(node) : append(node),
  )
  fetchMock = vi.fn().mockImplementation(async (path: string) => {
    if (path === '/api/public/site') return json(siteInfo(siteKey))
    if (path === '/api/categories')
      return json([{ id: 'c1', nameZh: '账号', nameEn: 'Account', sort: 0, active: true }])
    if (path === '/api/attachments/config')
      return json({
        maxBytes: 1000,
        maxPerMessage: 6,
        clientCompression: true,
        mimeTypes: ['image/png'],
      })
    if (path === '/api/tickets') return createResponse()
    return json([])
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  publicSite.value = null
})

describe('Turnstile on NewTicket', () => {
  it('without a site key: no script, no token', async () => {
    const w = await render()
    expect(scripts()).toHaveLength(0)
    expect(w.find('[data-test="turnstile"]').exists()).toBe(false)
    await fill(w)
    expect(submitButton(w).disabled).toBe(false)
    await w.get('form').trigger('submit')
    await flushPromises()
    const body = JSON.parse((createCalls()[0]?.[1] as RequestInit | undefined)?.body as string)
    expect(body).not.toHaveProperty('turnstileToken')
    expect(nav.push).toHaveBeenCalledWith('/t/9')
    w.unmount()
  })

  it('with a site key: loads api.js once, renders explicitly and sends the token', async () => {
    siteKey = 'site-key-1'
    const t = fakeTurnstile()
    const w = await render()
    expect(scripts()).toHaveLength(1)
    expect(scripts()[0]?.src).toContain('render=explicit')
    // a second widget (another visit) does not add the script again
    const w2 = await render()
    expect(scripts()).toHaveLength(1)
    w2.unmount()
    await finishScriptLoad(t)
    expect(t.render).toHaveBeenCalledTimes(1)
    expect(t.opts?.sitekey).toBe('site-key-1')

    await fill(w)
    expect(submitButton(w).disabled).toBe(true)
    t.opts?.callback('tok-1')
    await flushPromises()
    expect(submitButton(w).disabled).toBe(false)
    // the token expires: submitting is blocked again until a new one arrives
    t.opts?.['expired-callback']()
    await flushPromises()
    expect(submitButton(w).disabled).toBe(true)
    t.opts?.callback('tok-2')
    await flushPromises()
    await w.get('form').trigger('submit')
    await flushPromises()
    const body = JSON.parse((createCalls()[0]?.[1] as RequestInit | undefined)?.body as string)
    expect(body.turnstileToken).toBe('tok-2')
    w.unmount()
    expect(t.remove).toHaveBeenCalledWith('w1')
  })

  it('a rejected token shows the error and resets the widget', async () => {
    siteKey = 'k'
    createResponse = () => json({ error: { code: 'TURNSTILE_FAILED', message: 'x' } }, 400)
    const t = fakeTurnstile()
    const w = await render()
    await finishScriptLoad(t)
    await fill(w)
    t.opts?.callback('tok')
    await flushPromises()
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain(String(i18n.global.t('errors.TURNSTILE_FAILED')))
    expect(t.reset).toHaveBeenCalledWith('w1')
    // tokens are single use: wait for a fresh one
    expect(submitButton(w).disabled).toBe(true)
    w.unmount()
  })

  it('reports a script that fails to load', async () => {
    siteKey = 'k'
    const w = await render()
    scripts()[0]?.dispatchEvent(new Event('error'))
    await flushPromises()
    expect(w.get('[data-test="turnstile"]').text()).toContain(
      String(i18n.global.t('turnstile.loadFailed')),
    )
    expect(scripts()).toHaveLength(0)
    w.unmount()
  })
})

describe('NewTicket before the site info arrives', () => {
  it('keeps submit disabled until /api/public/site has answered', async () => {
    const pending: { answer?: (r: Response) => void } = {}
    const defaultImpl = fetchMock.getMockImplementation() as
      | ((path: string, init?: RequestInit) => Promise<Response>)
      | undefined
    fetchMock.mockImplementation((path: string, init?: RequestInit) =>
      path === '/api/public/site'
        ? new Promise<Response>((resolve) => {
            pending.answer = resolve
          })
        : defaultImpl?.(path, init),
    )
    const site = loadPublicSite(true)
    await loadCategories(true)
    const w = mount(NewTicket, {
      global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } },
      attachTo: document.body,
    })
    await flushPromises()
    await fill(w)
    expect(submitButton(w).disabled).toBe(true)
    pending.answer?.(json(siteInfo(null)))
    await site
    await flushPromises()
    expect(submitButton(w).disabled).toBe(false)
    w.unmount()
  })
})

describe('NewTicket ?from=N', () => {
  it('prefills the body with a reference to the earlier ticket', async () => {
    nav.route.query = { from: '12' }
    const w = await render()
    expect((w.get('textarea').element as HTMLTextAreaElement).value).toContain(
      String(i18n.global.t('newTicket.fromRef', { n: 12 })),
    )
    expect(String(i18n.global.t('newTicket.fromRef', { n: 12 }))).toContain('关联工单 #12')
    w.unmount()
  })

  it('ignores a malformed value', async () => {
    nav.route.query = { from: '12abc' }
    const w = await render()
    expect((w.get('textarea').element as HTMLTextAreaElement).value).toBe('')
    w.unmount()
  })
})
