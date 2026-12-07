import { RatingBody } from '@sub2api-ticket/shared'
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { resetAttachmentConfigCache } from '../src/attachments'
import { auth } from '../src/auth'
import { i18n } from '../src/i18n'
import TicketDetail from '../src/pages/TicketDetail.vue'

const nav = vi.hoisted(() => ({ route: { path: '/t/7', params: { number: '7' } } }))
vi.mock('vue-router', () => ({ useRoute: () => nav.route }))

const json = (body: unknown, status = 200) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const base = {
  id: 't7',
  number: 7,
  numberLabel: '#000007',
  subject: 'Help',
  categoryId: 'c',
  priority: 'normal',
  requester: { id: 'u1', email: 'u@x.com', username: 'alice' },
  assignee: null,
  context: null,
  createdAt: 1,
  updatedAt: 1,
  lastActivityAt: 1,
  firstResponseAt: null,
  resolvedAt: null,
  closedAt: null,
}

type State = { status: string; rating: unknown }
let state: State
let fetchMock: ReturnType<typeof vi.fn>
let ratingResponse: (init: RequestInit) => Response
let reopenFails = false

function stubApi() {
  fetchMock = vi.fn().mockImplementation(async (path: string, init: RequestInit = {}) => {
    if (path === '/api/tickets/7') return json({ ticket: { ...base, ...state }, messages: [] })
    if (path === '/api/tickets/7/reopen' && init.method === 'POST') {
      if (reopenFails) return json({ error: { code: 'INVALID_TRANSITION', message: 'x' } }, 409)
      state.status = 'open'
      // Contract: the requester's detail view, like GET /api/tickets/:number.
      return json({ ticket: { ...base, ...state }, messages: [] })
    }
    if (path === '/api/tickets/7/rating' && init.method === 'POST') return ratingResponse(init)
    if (path === '/api/me/notifications') return json({ replies: true })
    if (path === '/api/attachments/config')
      return json({
        maxBytes: 1000,
        maxPerMessage: 6,
        clientCompression: true,
        mimeTypes: ['image/png'],
      })
    return json([])
  })
  vi.stubGlobal('fetch', fetchMock)
}
const posts = (path: string) =>
  fetchMock.mock.calls.filter((c) => c[0] === path && (c[1] as RequestInit)?.method === 'POST')

async function render() {
  const w = mount(TicketDetail, {
    global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } },
    attachTo: document.body,
  })
  await flushPromises()
  return w
}

beforeEach(() => {
  i18n.global.locale.value = 'zh-CN'
  nav.route = reactive({ path: '/t/7', params: { number: '7' } })
  auth.user = { id: 'u1', email: 'u@x.com', username: 'alice', role: 'user' }
  auth.role = 'user'
  auth.scope = null
  state = { status: 'resolved', rating: null }
  reopenFails = false
  // Like the server: 200 { rating: { rating, comment (trimmed, '' → null), at } }.
  ratingResponse = (init) => {
    const b = JSON.parse(init.body as string) as { rating: number; comment?: string }
    return json({ rating: { rating: b.rating, comment: b.comment?.trim() || null, at: 5 } })
  }
  resetAttachmentConfigCache()
  stubApi()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  window.happyDOM.setURL('http://localhost/')
  auth.user = null
  auth.scope = null
})

describe('reopen and new ticket referencing', () => {
  it('a resolved ticket can be reopened', async () => {
    const w = await render()
    expect(w.find('[data-test="new-referencing"]').exists()).toBe(false)
    await w.get('[data-test="reopen"]').trigger('click')
    await flushPromises()
    expect(posts('/api/tickets/7/reopen')).toHaveLength(1)
    // reloaded: now open, the button is gone
    expect(w.find('[data-test="reopen"]').exists()).toBe(false)
    w.unmount()
  })

  it('shows the reopen error (409 INVALID_TRANSITION)', async () => {
    reopenFails = true
    const w = await render()
    await w.get('[data-test="reopen"]').trigger('click')
    await flushPromises()
    expect(w.text()).toContain(String(i18n.global.t('errors.INVALID_TRANSITION')))
    w.unmount()
  })

  it('a closed ticket links to a new ticket referencing it', async () => {
    state.status = 'closed'
    const w = await render()
    expect(w.find('[data-test="reopen"]').exists()).toBe(false)
    const link = w
      .findAllComponents(RouterLinkStub)
      .find((c) => c.attributes('data-test') === 'new-referencing')
    expect(link?.props('to')).toBe('/new?from=7')
    w.unmount()
  })

  it.each(['open', 'in_progress', 'waiting_user'])('%s: neither action nor rating', async (s) => {
    state.status = s
    const w = await render()
    expect(w.find('[data-test="reopen"]').exists()).toBe(false)
    expect(w.find('[data-test="new-referencing"]').exists()).toBe(false)
    expect(w.find('#rate').exists()).toBe(false)
    w.unmount()
  })
})

describe('rating', () => {
  it.each(['resolved', 'closed'])('%s and unrated: rate, then show the rating', async (s) => {
    state.status = s
    const w = await render()
    const widget = w.get('#rate')
    expect(widget.find('[data-test="rated"]').exists()).toBe(false)
    const submit = w.get('[data-test="rate-submit"]')
    expect((submit.element as HTMLButtonElement).disabled).toBe(true)
    await w.get('[data-test="star-4"]').trigger('click')
    await w.get('[data-test="rate-comment"]').setValue('  great  ')
    await w.get('[data-test="rate-form"]').trigger('submit')
    await flushPromises()
    const post = posts('/api/tickets/7/rating')
    expect(post).toHaveLength(1)
    const body = JSON.parse((post[0]?.[1] as RequestInit | undefined)?.body as string)
    expect(RatingBody.safeParse(body).success).toBe(true)
    expect(body).toEqual({ rating: 4, comment: 'great' })
    const rated = w.get('[data-test="rated"]')
    expect(rated.text()).toContain('great')
    expect(rated.attributes('aria-label')).toContain('4')
    expect(w.find('[data-test="rate-form"]').exists()).toBe(false)
    w.unmount()
  })

  it('omits an empty comment', async () => {
    const w = await render()
    await w.get('[data-test="star-5"]').trigger('click')
    await w.get('[data-test="rate-form"]').trigger('submit')
    await flushPromises()
    expect(
      JSON.parse(
        (posts('/api/tickets/7/rating')[0]?.[1] as RequestInit | undefined)?.body as string,
      ),
    ).toEqual({
      rating: 5,
    })
    w.unmount()
  })

  it('an already rated ticket shows the rating, no form', async () => {
    state.rating = { rating: 3, comment: null, at: 1 }
    const w = await render()
    expect(w.get('[data-test="rated"]').attributes('aria-label')).toContain('3')
    expect(w.find('[data-test="rate-form"]').exists()).toBe(false)
    w.unmount()
  })

  it('409 ALREADY_RATED shows the error and reloads', async () => {
    ratingResponse = () => {
      state.rating = { rating: 2, comment: null, at: 1 }
      return json({ error: { code: 'ALREADY_RATED', message: 'x' } }, 409)
    }
    const w = await render()
    await w.get('[data-test="star-4"]').trigger('click')
    await w.get('[data-test="rate-form"]').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain(String(i18n.global.t('errors.ALREADY_RATED')))
    expect(w.get('[data-test="rated"]').attributes('aria-label')).toContain('2')
    w.unmount()
  })

  it('scrolls to the widget for a #rate link', async () => {
    window.happyDOM.setURL('http://localhost/t/7#rate')
    const scroll = vi.fn()
    HTMLElement.prototype.scrollIntoView = scroll
    const w = await render()
    expect(scroll).toHaveBeenCalled()
    expect(scroll.mock.contexts[0]).toBe(w.get('#rate').element)
    w.unmount()
  })

  it('staff never see the rating widget or reopen on the agent page', async () => {
    nav.route = reactive({ path: '/agent/t/7', params: { number: '7' } })
    auth.role = 'agent'
    fetchMock.mockImplementation(async (path: string) =>
      path === '/api/agent/tickets/7'
        ? json({ ticket: { ...base, ...state, tags: [] }, messages: [] })
        : path === '/api/agent/tickets/7/presence'
          ? json({ others: [] })
          : path === '/api/attachments/config'
            ? json({
                maxBytes: 1000,
                maxPerMessage: 6,
                clientCompression: true,
                mimeTypes: ['image/png'],
              })
            : json([]),
    )
    const w = await render()
    expect(w.find('#rate').exists()).toBe(false)
    expect(w.find('[data-test="reopen"]').exists()).toBe(false)
    w.unmount()
  })
})

describe('moving between tickets', () => {
  it('does not carry a rating over to the next ticket', async () => {
    state.rating = { rating: 3, comment: null, at: 1 }
    fetchMock.mockImplementation(async (path: string) => {
      if (path === '/api/tickets/7') return json({ ticket: { ...base, ...state }, messages: [] })
      if (path === '/api/tickets/8')
        return json({
          ticket: {
            ...base,
            id: 't8',
            number: 8,
            numberLabel: '#000008',
            status: 'resolved',
            rating: null,
          },
          messages: [],
        })
      if (path === '/api/attachments/config')
        return json({
          maxBytes: 1000,
          maxPerMessage: 6,
          clientCompression: true,
          mimeTypes: ['image/png'],
        })
      return json({ replies: true })
    })
    const w = await render()
    expect(w.find('[data-test="rated"]').exists()).toBe(true)
    nav.route.params.number = '8'
    await flushPromises()
    expect(w.find('[data-test="rated"]').exists()).toBe(false)
    expect(w.find('[data-test="rate-form"]').exists()).toBe(true)
    w.unmount()
  })
})

describe('link (restricted) sessions', () => {
  beforeEach(() => {
    auth.scope = { ticketNumber: 7 }
  })

  it('can reopen and rate; other off-whitelist actions stay hidden', async () => {
    state.status = 'resolved'
    let w = await render()
    expect(w.find('[data-test="reopen"]').exists()).toBe(true)
    expect(w.find('#rate').exists()).toBe(true)
    expect(w.text()).not.toContain(String(i18n.global.t('detail.closeTicket')))
    expect(w.find('#notify-replies').exists()).toBe(false)
    w.unmount()

    state.status = 'closed'
    w = await render()
    expect(w.find('#rate').exists()).toBe(true)
    expect(w.find('[data-test="new-referencing"]').exists()).toBe(false)
    w.unmount()
  })
})
