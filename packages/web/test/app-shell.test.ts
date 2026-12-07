import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import App from '../src/App.vue'
import { auth } from '../src/auth'
import { i18n } from '../src/i18n'
import { ui } from '../src/ui'

const tt = (key: string) => i18n.global.t(key)

async function mountAt(path: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:p(.*)*', component: { template: '<div data-test="page" />' } }],
  })
  await router.push(path)
  const w = mount(App, { global: { plugins: [i18n, router] } })
  await flushPromises()
  return { w, router }
}

describe('app shell navigation', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })),
    )
  })
  afterEach(() => {
    auth.user = null
    auth.role = 'user'
    ui.embedded = false
    vi.unstubAllGlobals()
  })

  it('shows no top bar to a plain user inside sub2api', async () => {
    auth.user = { id: 'u', email: 'u@x.test', username: 'u', role: 'user' }
    auth.role = 'user'
    ui.embedded = true
    const { w } = await mountAt('/')
    expect(w.find('header').exists()).toBe(false)
    expect(w.find('[data-test="page"]').exists()).toBe(true)
    w.unmount()
  })

  it('keeps the top bar with the site name for a plain user outside sub2api', async () => {
    auth.user = { id: 'u', email: 'u@x.test', username: 'u', role: 'user' }
    auth.role = 'user'
    const { w } = await mountAt('/')
    expect(w.find('[data-test="site-name"]').exists()).toBe(true)
    w.unmount()
  })

  it('gives admins one Admin entry and a grouped sidebar on admin pages', async () => {
    auth.user = { id: 'a', email: 'a@x.test', username: 'a', role: 'admin' }
    auth.role = 'admin'
    ui.embedded = true
    const { w, router } = await mountAt('/')
    const top = () => w.get('[data-test="main-nav"]').findAll('a')
    expect(top().map((a) => a.attributes('href'))).toEqual([
      '/',
      '/agent',
      '/agent/canned',
      '/me/notifications',
      '/stats',
      '/admin/settings/general',
    ])
    expect(w.find('[data-test="admin-nav"]').exists()).toBe(false)

    await router.push('/admin/email/outbox')
    await flushPromises()
    const admin = top().find((a) => a.text() === tt('nav.admin'))
    expect(admin?.classes()).toContain('font-medium')
    const side = w.get('[data-test="admin-nav"]')
    for (const g of ['nav.groupSettings', 'nav.email', 'nav.groupData', 'nav.groupReports']) {
      expect(side.text()).toContain(tt(g))
    }
    const active = side.findAll('a').filter((a) => a.classes().includes('font-medium'))
    expect(active.map((a) => a.attributes('href'))).toEqual(['/admin/email/outbox'])
    w.unmount()
  })

  it('shows agents the workspace links without the Admin entry', async () => {
    auth.user = { id: 'g', email: 'g@x.test', username: 'g', role: 'agent' }
    auth.role = 'agent'
    ui.embedded = true
    const { w } = await mountAt('/agent')
    const hrefs = w
      .get('[data-test="main-nav"]')
      .findAll('a')
      .map((a) => a.attributes('href'))
    expect(hrefs).toContain('/agent')
    expect(hrefs).not.toContain('/admin/settings/general')
    w.unmount()
  })
})
