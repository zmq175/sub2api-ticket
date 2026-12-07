import type { AttachmentDto } from '@sub2api-ticket/shared'
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AttachmentGallery from '../src/components/AttachmentGallery.vue'
import ImageLightbox from '../src/components/ImageLightbox.vue'
import { i18n } from '../src/i18n'
import TicketDetail from '../src/pages/TicketDetail.vue'

vi.mock('vue-router', () => ({ useRoute: () => ({ path: '/t/1', params: { number: '1' } }) }))

const att = (n: number, over: Partial<AttachmentDto> = {}): AttachmentDto => ({
  id: `a${n}`,
  mime: 'image/png',
  size: 1000,
  width: 640,
  height: 480,
  filename: `pic${n}.png`,
  url: `/api/files/a${n}?exp=1&sig=s`,
  expiresAt: 1,
  purgedAt: null,
  ...over,
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('AttachmentGallery', () => {
  it('renders thumbnails with dimensions and lazy loading', () => {
    const w = mount(AttachmentGallery, {
      props: { attachments: [att(1), att(2, { filename: null, width: null, height: null })] },
      global: { plugins: [i18n] },
    })
    const imgs = w.findAll('img')
    expect(imgs).toHaveLength(2)
    expect(imgs[0]?.attributes()).toMatchObject({
      src: '/api/files/a1?exp=1&sig=s',
      width: '640',
      height: '480',
      loading: 'lazy',
      decoding: 'async',
      alt: 'pic1.png',
    })
    expect(imgs[1]?.attributes('alt')).toBeTruthy()
    expect(imgs[1]?.attributes('alt')).not.toBe('null')
    expect(imgs[1]?.attributes('width')).toBeUndefined()
  })

  it('renders nothing for no attachments', () => {
    const w = mount(AttachmentGallery, {
      props: { attachments: [] },
      global: { plugins: [i18n] },
    })
    expect(w.find('img').exists()).toBe(false)
  })

  it('emits expired only once even when several images fail', async () => {
    const w = mount(AttachmentGallery, {
      props: { attachments: [att(1), att(2)] },
      global: { plugins: [i18n] },
    })
    for (const img of w.findAll('img')) await img.trigger('error')
    expect(w.emitted('expired')).toHaveLength(1)
  })

  it('opens the lightbox on click', async () => {
    const w = mount(AttachmentGallery, {
      props: { attachments: [att(1), att(2)] },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
    const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]')
    expect(dialog()).toBeNull()
    const thumb = w.findAll('button')[1]
    await thumb?.trigger('click')
    await flushPromises()
    // teleported to <body>, outside the gallery
    expect(dialog()?.parentElement).toBe(document.body)
    expect(w.element.contains(dialog())).toBe(false)
    expect(dialog()?.textContent).toContain('pic2.png')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(thumb?.element)
    w.unmount()
  })
})

describe('AttachmentGallery purged attachments', () => {
  const purged = (n: number) =>
    att(n, { url: null, expiresAt: null, purgedAt: 5, width: null, height: null })

  it('shows a placeholder instead of an image and never asks for a link refresh', async () => {
    const w = mount(AttachmentGallery, {
      props: { attachments: [purged(1), att(2)] },
      global: { plugins: [i18n] },
    })
    const placeholders = w.findAll('[data-test="attachment-unavailable"]')
    expect(placeholders).toHaveLength(1)
    expect(placeholders[0]?.text()).toBe(i18n.global.t('attachments.purged'))
    // One <img> only (the live attachment), none for the purged one.
    const imgs = w.findAll('img')
    expect(imgs).toHaveLength(1)
    expect(imgs[0]?.attributes('src')).toBe('/api/files/a2?exp=1&sig=s')
    expect(w.html()).not.toContain('a1?')
    // The placeholder is not a button: nothing to open.
    expect(placeholders[0]?.element.closest('button')).toBeNull()
    await placeholders[0]?.trigger('click')
    expect(w.emitted('expired')).toBeUndefined()
  })

  it('an all-purged gallery renders no image and emits nothing', () => {
    const w = mount(AttachmentGallery, {
      props: { attachments: [purged(1), purged(2)] },
      global: { plugins: [i18n] },
    })
    expect(w.find('img').exists()).toBe(false)
    expect(w.findAll('[data-test="attachment-unavailable"]')).toHaveLength(2)
    expect(w.emitted('expired')).toBeUndefined()
  })

  it('a null url without purgedAt says the image is unavailable, not deleted', async () => {
    // The server also returns url: null when it cannot sign links (e.g. a damaged link setting).
    const w = mount(AttachmentGallery, {
      props: { attachments: [att(1, { url: null, expiresAt: null, purgedAt: null }), purged(2)] },
      global: { plugins: [i18n] },
    })
    const placeholders = w.findAll('[data-test="attachment-unavailable"]')
    expect(placeholders).toHaveLength(2)
    expect(placeholders[0]?.text()).toBe(i18n.global.t('attachments.unavailable'))
    expect(placeholders[0]?.text()).not.toBe(i18n.global.t('attachments.purged'))
    expect(placeholders[1]?.text()).toBe(i18n.global.t('attachments.purged'))
    expect(w.find('img').exists()).toBe(false)
    await placeholders[0]?.trigger('click')
    expect(w.emitted('expired')).toBeUndefined()
  })

  it('the lightbox pages only through the images that still exist', async () => {
    const w = mount(AttachmentGallery, {
      props: { attachments: [att(1), purged(2), att(3)] },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
    const text = () => document.body.querySelector('[role="dialog"]')?.textContent ?? ''
    await w.findAll('button')[1]?.trigger('click')
    await flushPromises()
    expect(text()).toContain('pic3.png')
    expect(text()).toContain('2 / 2')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    await flushPromises()
    expect(text()).toContain('pic1.png')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    w.unmount()
  })
})

describe('ImageLightbox purged item', () => {
  it('shows the placeholder without an image or an open link', async () => {
    const w = mount(ImageLightbox, {
      props: {
        items: [att(1, { url: null, expiresAt: null, purgedAt: 5 })],
        index: 0,
        open: true,
      },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
    await flushPromises()
    const dlg = document.body.querySelector<HTMLElement>('[role="dialog"]')
    expect(dlg?.querySelector('[data-test="lightbox-unavailable"]')?.textContent?.trim()).toBe(
      i18n.global.t('attachments.purged'),
    )
    expect(dlg?.querySelector('img')).toBeNull()
    expect(dlg?.querySelector('a[target="_blank"]')).toBeNull()
    w.unmount()
  })
})

describe('ImageLightbox unavailable item', () => {
  it('a null url without purgedAt shows the neutral text', async () => {
    const w = mount(ImageLightbox, {
      props: {
        items: [att(1, { url: null, expiresAt: null, purgedAt: null })],
        index: 0,
        open: true,
      },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
    await flushPromises()
    const dlg = document.body.querySelector<HTMLElement>('[role="dialog"]')
    expect(dlg?.querySelector('[data-test="lightbox-unavailable"]')?.textContent?.trim()).toBe(
      i18n.global.t('attachments.unavailable'),
    )
    expect(dlg?.querySelector('img')).toBeNull()
    expect(dlg?.querySelector('a[target="_blank"]')).toBeNull()
    w.unmount()
  })
})

describe('ImageLightbox', () => {
  it('lightbox keyboard navigation and focus return', async () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    const w = mount(ImageLightbox, {
      props: {
        items: [att(1), att(2), att(3)],
        index: 0,
        open: true,
        'onUpdate:open': (v: boolean | undefined) => w.setProps({ open: v }),
        'onUpdate:index': (v: number | undefined) => w.setProps({ index: v }),
      },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
    await flushPromises()
    const q = (s: string) => document.body.querySelector<HTMLElement>(s)
    const dlg = q('[role="dialog"]')
    expect(dlg?.getAttribute('aria-modal')).toBe('true')
    expect(document.activeElement).toBe(q('[data-testid="lightbox-close"]'))
    expect(dlg?.textContent).toContain('pic1.png')
    expect(dlg?.textContent).toContain('640')

    const link = q('a[target="_blank"]')
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer')
    expect(link?.getAttribute('href')).toBe('/api/files/a1?exp=1&sig=s')

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    await flushPromises()
    const text = () => q('[role="dialog"]')?.textContent ?? ''
    expect(text()).toContain('pic2.png')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    await flushPromises()
    expect(text()).toContain('pic3.png') // clamped, no wrap
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    await flushPromises()
    expect(text()).toContain('pic2.png')

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(q('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    w.unmount()
  })
})

describe('TicketDetail expired refresh', () => {
  const ticket = {
    id: 't',
    number: 1,
    numberLabel: '#000001',
    subject: 'Help',
    categoryId: 'c',
    priority: 'normal',
    status: 'open',
    requester: { id: 'u', email: 'u@x.com', username: 'u' },
    assignee: null,
    context: null,
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
    firstResponseAt: null,
    resolvedAt: null,
    closedAt: null,
  }
  it('reloads the ticket once on expired, then never again', async () => {
    const f = vi.fn().mockImplementation(async (path: string) => {
      const body = path.startsWith('/api/categories')
        ? []
        : path === '/api/attachments/config'
          ? { maxBytes: 1000, maxPerMessage: 6, clientCompression: true, mimeTypes: ['image/png'] }
          : {
              ticket,
              messages: [
                {
                  id: 'm1',
                  kind: 'message',
                  body: 'hi',
                  author: { id: 'u', username: 'u', isStaff: false },
                  event: null,
                  attachments: [att(1)],
                  createdAt: 1,
                },
              ],
            }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', f)
    const w = mount(TicketDetail, {
      global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } },
    })
    await flushPromises()
    const loads = () => f.mock.calls.filter((c) => String(c[0]).startsWith('/api/tickets/1')).length
    expect(loads()).toBe(1)
    const gallery = w.getComponent(AttachmentGallery)
    gallery.vm.$emit('expired')
    await flushPromises()
    expect(loads()).toBe(2)
    w.getComponent(AttachmentGallery).vm.$emit('expired')
    await flushPromises()
    expect(loads()).toBe(2)
  })
})
