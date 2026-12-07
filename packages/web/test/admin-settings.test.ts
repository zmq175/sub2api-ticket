import {
  AutomationSettings,
  DEFAULT_SLA_TARGETS,
  GeneralSettings,
  type GeneralSettingsDto,
  LimitsSettings,
  type LimitsSettingsDto,
  SlaSettings,
  UserContextSettings,
  WorkspaceSettings,
} from '@sub2api-ticket/shared'
import { flushPromises, mount, RouterLinkStub, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import App from '../src/App.vue'
import { auth } from '../src/auth'
import { i18n } from '../src/i18n'
import CategoriesAdmin from '../src/pages/CategoriesAdmin.vue'
import EmailSettingsAdmin from '../src/pages/EmailSettingsAdmin.vue'
import GeneralSettingsAdmin from '../src/pages/GeneralSettingsAdmin.vue'
import LimitsAdmin from '../src/pages/LimitsAdmin.vue'
import SlaAdmin from '../src/pages/SlaAdmin.vue'
import TagsAdmin from '../src/pages/TagsAdmin.vue'
import TeamAdmin from '../src/pages/TeamAdmin.vue'
import UserContextAdmin from '../src/pages/UserContextAdmin.vue'
import WorkspaceAdmin from '../src/pages/WorkspaceAdmin.vue'
import { createAppRouter } from '../src/router'
import { loadPublicSite, publicSite } from '../src/site'
import { applyUiParams, ui } from '../src/ui'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const apiError = (code: string, status: number) => json({ error: { code, message: 'x' } }, status)

type Handler = (path: string, init?: RequestInit) => Response | Promise<Response>
function stub(handler: Handler) {
  const f = vi.fn().mockImplementation(async (p: string, init?: RequestInit) => handler(p, init))
  vi.stubGlobal('fetch', f)
  return f
}
const callsTo = (f: ReturnType<typeof vi.fn>, path: string, method = 'GET') =>
  f.mock.calls.filter(
    (c) => c[0] === path && ((c[1] as RequestInit | undefined)?.method ?? 'GET') === method,
  )
const bodyOf = (call: unknown[] | undefined) =>
  JSON.parse(((call?.[1] ?? {}) as RequestInit).body as string)

const mountPage = (c: Parameters<typeof mount>[0]) =>
  mount(c, { global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } } })
const tt = (key: string, args?: Record<string, unknown>) =>
  args ? i18n.global.t(key, args) : i18n.global.t(key)
const submit = async (w: VueWrapper, form: string) => {
  await w.get(form).trigger('submit')
  await flushPromises()
}

afterEach(() => vi.unstubAllGlobals())

/** Every settings page: a 2xx save shows the notice, editing again hides it. */
async function expectSavedNoticeClearsOnEdit(w: VueWrapper, editSelector: string, value: string) {
  expect(w.find('[data-test="saved"]').exists()).toBe(true)
  await w.get(editSelector).setValue(value)
  expect(w.find('[data-test="saved"]').exists()).toBe(false)
}

// ---------------------------------------------------------------------------------------------
describe('GeneralSettingsAdmin', () => {
  const dto: GeneralSettingsDto = {
    siteName: 'Desk',
    primaryColor: '#2563eb',
    defaultLocale: 'zh',
    timezone: 'UTC',
    openInSiteUrl: '',
    hasLogo: false,
    sub2apiBaseUrl: 'https://sub2api.test',
  }
  const handler =
    (
      put: (init: RequestInit) => Response = (i) =>
        json({ ...dto, ...JSON.parse(i.body as string) }),
    ) =>
    (p: string, init?: RequestInit) => {
      if (p === '/api/admin/settings/general' && init?.method === 'PUT') return put(init)
      if (p === '/api/admin/settings/general') return json(dto)
      if (p === '/api/public/site') return json({ siteName: 'Desk', primaryColor: '#2563eb' })
      return json({})
    }

  it('loads, edits and saves a body matching the GeneralSettings schema', async () => {
    const f = stub(handler())
    const w = mountPage(GeneralSettingsAdmin)
    await flushPromises()
    expect((w.get('#gen-site-name').element as HTMLInputElement).value).toBe('Desk')
    expect(w.get('[data-test="sub2api-url"]').text()).toBe('https://sub2api.test')
    await w.get('#gen-site-name').setValue('  Help Center ')
    await w.get('#gen-color').setValue('#FF0000')
    await w.get('#gen-locale').setValue('en')
    await w.get('#gen-timezone').setValue('Asia/Shanghai')
    await w.get('#gen-open-url').setValue('https://acme.test/')
    await submit(w, '#general-form')
    const body = bodyOf(callsTo(f, '/api/admin/settings/general', 'PUT')[0])
    expect(body).toEqual({
      siteName: 'Help Center',
      primaryColor: '#FF0000',
      defaultLocale: 'en',
      timezone: 'Asia/Shanghai',
      openInSiteUrl: 'https://acme.test/',
    })
    expect(GeneralSettings.safeParse(body).success).toBe(true)
    // Branding is refetched past the HTTP cache so the header follows at once.
    const refetch = f.mock.calls.find((c) => c[0] === '/api/public/site')
    expect((refetch?.[1] as RequestInit | undefined)?.cache).toBe('no-store')
    await expectSavedNoticeClearsOnEdit(w, '#gen-site-name', 'Other')
  })

  it('rejects an invalid color or time zone without calling the server', async () => {
    const f = stub(handler())
    const w = mountPage(GeneralSettingsAdmin)
    await flushPromises()
    await w.get('#gen-color').setValue('blue')
    await submit(w, '#general-form')
    expect(w.get('[data-test="form-error"]').text()).toBe(tt('generalSettings.errColor'))
    await w.get('#gen-color').setValue('#123456')
    await w.get('#gen-timezone').setValue('Mars/Olympus')
    await submit(w, '#general-form')
    expect(w.get('[data-test="form-error"]').text()).toBe(tt('generalSettings.errTimezone'))
    expect(callsTo(f, '/api/admin/settings/general', 'PUT')).toHaveLength(0)
  })

  it('shows the server error code as its message', async () => {
    stub(handler(() => apiError('VALIDATION_FAILED', 400)))
    const w = mountPage(GeneralSettingsAdmin)
    await flushPromises()
    await submit(w, '#general-form')
    expect(w.get('[data-test="form-error"]').text()).toBe(tt('errors.VALIDATION_FAILED'))
    expect(w.find('[data-test="saved"]').exists()).toBe(false)
  })

  it('uploads the logo as raw bytes and rejects SVG or oversize files locally', async () => {
    const f = stub((p, init) =>
      p === '/api/admin/settings/general/logo'
        ? json({ ...dto, hasLogo: true })
        : handler()(p, init),
    )
    const w = mountPage(GeneralSettingsAdmin)
    await flushPromises()
    const input = w.get('#gen-logo-file')
    const pick = async (file: File) => {
      Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
      await input.trigger('change')
      await flushPromises()
    }
    await pick(new File(['<svg/>'], 'a.svg', { type: 'image/svg+xml' }))
    expect(w.get('[data-test="logo-error"]').text()).toBe(tt('errors.LOGO_INVALID'))
    await pick(new File([new Uint8Array(100 * 1024 + 1)], 'big.png', { type: 'image/png' }))
    expect(w.get('[data-test="logo-error"]').text()).toBe(tt('errors.LOGO_INVALID'))
    expect(callsTo(f, '/api/admin/settings/general/logo', 'PUT')).toHaveLength(0)

    const png = new File([new Uint8Array([137, 80, 78, 71])], 'logo.png', { type: 'image/png' })
    await pick(png)
    const put = callsTo(f, '/api/admin/settings/general/logo', 'PUT')[0]
    const init = put?.[1] as RequestInit
    expect(init.body).toBe(png)
    expect(new Headers(init.headers).get('content-type')).toBe('image/png')
    expect(w.find('[data-test="logo-error"]').exists()).toBe(false)
    expect(w.find('[data-test="logo-preview"]').exists()).toBe(true)

    await w.get('[data-test="logo-delete"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, '/api/admin/settings/general/logo', 'DELETE')).toHaveLength(1)
  })

  it('maps a 413 on the logo upload to the logo message', async () => {
    stub((p, init) =>
      p === '/api/admin/settings/general/logo'
        ? apiError('PAYLOAD_TOO_LARGE', 413)
        : handler()(p, init),
    )
    const w = mountPage(GeneralSettingsAdmin)
    await flushPromises()
    const input = w.get('#gen-logo-file')
    const file = new File([new Uint8Array(10)], 'x.webp', { type: 'image/webp' })
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    await flushPromises()
    expect(w.get('[data-test="logo-error"]').text()).toBe(tt('errors.LOGO_INVALID'))
  })

  it('reports the sub2api connectivity check', async () => {
    let ok = true
    stub((p, init) =>
      p === '/api/admin/settings/general/check-sub2api'
        ? json(
            ok
              ? { ok: true, status: 200, latencyMs: 42 }
              : { ok: false, status: null, latencyMs: 5000, error: 'timeout' },
          )
        : handler()(p, init),
    )
    const w = mountPage(GeneralSettingsAdmin)
    await flushPromises()
    await w.get('[data-test="check-sub2api"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="check-result"]').text()).toBe(
      tt('generalSettings.checkOk', { status: 200, ms: 42 }),
    )
    ok = false
    await w.get('[data-test="check-sub2api"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="check-result"]').text()).toBe(
      tt('generalSettings.checkFail', { ms: 5000, error: 'timeout' }),
    )
  })
})

// ---------------------------------------------------------------------------------------------
describe('LimitsAdmin', () => {
  const dto: LimitsSettingsDto = {
    ticketsPerHour: 5,
    maxOpenTickets: 10,
    repliesPerHour: 60,
    uploadsPerDay: 50,
    turnstile: { enabled: false, siteKey: '', secretKeySet: true },
  }
  const handler =
    (put: () => Response = () => json(dto), get: LimitsSettingsDto = dto) =>
    (_p: string, init?: RequestInit) =>
      init?.method === 'PUT' ? put() : json(get)

  it('keeps a stored secret when the field stays blank and saves a schema-valid body', async () => {
    const f = stub(handler())
    const w = mountPage(LimitsAdmin)
    await flushPromises()
    expect(w.get('#ts-secret').attributes('placeholder')).toBe(tt('settings.secretSet'))
    await w.get('#lim-tickets').setValue('8')
    await w.get('#lim-replies').setValue('100')
    await submit(w, '#limits-form')
    const body = bodyOf(callsTo(f, '/api/admin/settings/limits', 'PUT')[0])
    expect(body).toEqual({
      ticketsPerHour: 8,
      maxOpenTickets: 10,
      repliesPerHour: 100,
      uploadsPerDay: 50,
      turnstile: { enabled: false, siteKey: '' },
    })
    expect('secretKey' in body.turnstile).toBe(false)
    expect(LimitsSettings.safeParse(body).success).toBe(true)
    await expectSavedNoticeClearsOnEdit(w, '#lim-open', '9')
  })

  it('disables saving while Turnstile is on without both keys', async () => {
    const f = stub(
      handler(undefined, {
        ...dto,
        turnstile: { enabled: false, siteKey: '', secretKeySet: false },
      }),
    )
    const w = mountPage(LimitsAdmin)
    await flushPromises()
    expect(w.get('#ts-secret').attributes('placeholder')).toBe(tt('settings.secretUnset'))
    const save = () => w.get('[data-test="save-limits"]')
    await w.get('#ts-enabled').setValue(true)
    expect(save().attributes('disabled')).toBeDefined()
    expect(w.get('[data-test="ts-incomplete"]').text()).toBe(tt('limits.incomplete'))
    await w.get('#ts-site-key').setValue('0x4AAA')
    expect(save().attributes('disabled')).toBeDefined()
    await submit(w, '#limits-form')
    expect(callsTo(f, '/api/admin/settings/limits', 'PUT')).toHaveLength(0)
    await w.get('#ts-secret').setValue('s3cret')
    expect(save().attributes('disabled')).toBeUndefined()
    expect(w.find('[data-test="ts-incomplete"]').exists()).toBe(false)
    await submit(w, '#limits-form')
    expect(bodyOf(callsTo(f, '/api/admin/settings/limits', 'PUT')[0]).turnstile).toEqual({
      enabled: true,
      siteKey: '0x4AAA',
      secretKey: 's3cret',
    })
  })

  it('clearing the secret sends null and blocks enabling', async () => {
    const f = stub(
      handler(undefined, {
        ...dto,
        turnstile: { enabled: true, siteKey: 'k', secretKeySet: true },
      }),
    )
    const w = mountPage(LimitsAdmin)
    await flushPromises()
    expect(w.get('[data-test="save-limits"]').attributes('disabled')).toBeUndefined()
    await w.get('[data-test="ts-secret-clear"]').trigger('click')
    expect(w.get('[data-test="save-limits"]').attributes('disabled')).toBeDefined()
    await w.get('#ts-enabled').setValue(false)
    await submit(w, '#limits-form')
    expect(bodyOf(callsTo(f, '/api/admin/settings/limits', 'PUT')[0]).turnstile).toEqual({
      enabled: false,
      siteKey: 'k',
      secretKey: null,
    })
  })

  it('rejects out-of-range limits locally and shows server codes', async () => {
    const f = stub(handler(() => apiError('TURNSTILE_INCOMPLETE', 422)))
    const w = mountPage(LimitsAdmin)
    await flushPromises()
    await w.get('#lim-open').setValue('101')
    await submit(w, '#limits-form')
    expect(w.get('[data-test="form-error"]').text()).toBe(
      tt('settings.errRange', { field: tt('limits.maxOpenTickets'), min: 1, max: 100 }),
    )
    expect(callsTo(f, '/api/admin/settings/limits', 'PUT')).toHaveLength(0)
    await w.get('#lim-open').setValue('10')
    await submit(w, '#limits-form')
    expect(w.get('[data-test="form-error"]').text()).toBe(tt('errors.TURNSTILE_INCOMPLETE'))
  })
})

// ---------------------------------------------------------------------------------------------
describe('SlaAdmin', () => {
  const slaDto: SlaSettings = {
    enabled: true,
    targets: structuredClone(DEFAULT_SLA_TARGETS),
    businessHours: { mode: '24x7' },
  }
  const autoDto: AutomationSettings = { autoResolveDays: 7, autoCloseDays: 7, autoAssign: 'none' }
  const handler =
    (slaPut: (init: RequestInit) => Response = (i) => json(JSON.parse(i.body as string))) =>
    (p: string, init?: RequestInit) => {
      if (p === '/api/admin/settings/sla')
        return init?.method === 'PUT' ? slaPut(init) : json(slaDto)
      if (p === '/api/admin/settings/automation')
        return init?.method === 'PUT' ? json(JSON.parse(init.body as string)) : json(autoDto)
      return json({})
    }

  it('switches between 24×7 and custom hours and saves a schema-valid week', async () => {
    const f = stub(handler())
    const w = mountPage(SlaAdmin)
    await flushPromises()
    expect(w.find('[data-test="sla-week"]').exists()).toBe(false)
    await w.get('#sla-mode-custom').setValue(true)
    expect(w.findAll('[id^="sla-day-open-"]')).toHaveLength(7)
    // Sunday closed by default; open Saturday 10:00–14:00 and give Friday a midnight close.
    await w.get('#sla-day-open-5').setValue(true)
    await w.get('#sla-day-start-5').setValue('10:00')
    await w.get('#sla-day-end-5').setValue('14:00')
    await w.get('#sla-day-end-4').setValue('24:00')
    await submit(w, '#sla-form')
    const body = bodyOf(callsTo(f, '/api/admin/settings/sla', 'PUT')[0])
    expect(SlaSettings.safeParse(body).success).toBe(true)
    expect(body.businessHours).toEqual({
      mode: 'custom',
      week: [
        { start: '09:00', end: '18:00' },
        { start: '09:00', end: '18:00' },
        { start: '09:00', end: '18:00' },
        { start: '09:00', end: '18:00' },
        { start: '09:00', end: '24:00' },
        { start: '10:00', end: '14:00' },
        null,
      ],
    })
    // Back to 24×7.
    await w.get('#sla-mode-24x7').setValue(true)
    await submit(w, '#sla-form')
    expect(bodyOf(callsTo(f, '/api/admin/settings/sla', 'PUT')[1]).businessHours).toEqual({
      mode: '24x7',
    })
  })

  it('flags end <= start at once and does not save', async () => {
    const f = stub(handler())
    const w = mountPage(SlaAdmin)
    await flushPromises()
    await w.get('#sla-mode-custom').setValue(true)
    await w.get('#sla-day-end-0').setValue('09:00')
    expect(w.get('[data-test="sla-day-error-0"]').text()).toBe(tt('sla.errEndBeforeStart'))
    expect(w.get('[data-test="save-sla"]').attributes('disabled')).toBeDefined()
    await submit(w, '#sla-form')
    expect(callsTo(f, '/api/admin/settings/sla', 'PUT')).toHaveLength(0)
    await w.get('#sla-day-end-0').setValue('8:00')
    expect(w.get('[data-test="sla-day-error-0"]').text()).toBe(tt('sla.errTimeFormat'))
    await w.get('#sla-day-end-0').setValue('17:30')
    expect(w.find('[data-test="sla-day-error-0"]').exists()).toBe(false)
    // A week with no open day is refused too.
    for (let i = 0; i < 5; i++) await w.get(`#sla-day-open-${i}`).setValue(false)
    expect(w.find('[data-test="sla-no-open-day"]').exists()).toBe(true)
    expect(w.get('[data-test="save-sla"]').attributes('disabled')).toBeDefined()
  })

  it('shows the target minutes as hours next to the input', async () => {
    stub(handler())
    const w = mountPage(SlaAdmin)
    await flushPromises()
    expect(w.get('[data-test="dur-resolve-urgent"]').text()).toBe(tt('sla.duration.h', { h: 8 }))
    expect(w.get('[data-test="dur-first-urgent"]').text()).toBe(tt('sla.duration.h', { h: 1 }))
    await w.get('#sla-first-urgent').setValue('90')
    expect(w.get('[data-test="dur-first-urgent"]').text()).toBe(
      tt('sla.duration.hm', { h: 1, m: 30 }),
    )
    await w.get('#sla-first-urgent').setValue('45')
    expect(w.get('[data-test="dur-first-urgent"]').text()).toBe(tt('sla.duration.m', { m: 45 }))
  })

  it('saves targets and shows the server error code', async () => {
    const f = stub(handler(() => apiError('VALIDATION_FAILED', 400)))
    const w = mountPage(SlaAdmin)
    await flushPromises()
    await w.get('#sla-resolve-low').setValue('6000')
    await w.get('#sla-enabled').setValue(false)
    await submit(w, '#sla-form')
    const body = bodyOf(callsTo(f, '/api/admin/settings/sla', 'PUT')[0])
    expect(body.enabled).toBe(false)
    expect(body.targets.low).toEqual({ firstResponseMinutes: 1440, resolveMinutes: 6000 })
    expect(w.get('#sla-form [data-test="form-error"]').text()).toBe(tt('errors.VALIDATION_FAILED'))
    await w.get('#sla-first-low').setValue('0')
    await submit(w, '#sla-form')
    expect(w.get('#sla-form [data-test="form-error"]').text()).toBe(tt('sla.errTarget'))
    expect(callsTo(f, '/api/admin/settings/sla', 'PUT')).toHaveLength(1)
  })

  it('saves automation settings separately', async () => {
    const f = stub(handler())
    const w = mountPage(SlaAdmin)
    await flushPromises()
    await w.get('#auto-resolve').setValue('0')
    await w.get('#auto-close').setValue('14')
    await w.get('#auto-assign').setValue('round_robin')
    await submit(w, '#automation-form')
    const body = bodyOf(callsTo(f, '/api/admin/settings/automation', 'PUT')[0])
    expect(body).toEqual({ autoResolveDays: 0, autoCloseDays: 14, autoAssign: 'round_robin' })
    expect(AutomationSettings.safeParse(body).success).toBe(true)
    expect(callsTo(f, '/api/admin/settings/sla', 'PUT')).toHaveLength(0)
    expect(w.get('#automation-form [data-test="saved"]').text()).toBe(tt('automation.saved'))
    await w.get('#auto-close').setValue('15')
    expect(w.find('#automation-form [data-test="saved"]').exists()).toBe(false)
    await w.get('#auto-close').setValue('91')
    await submit(w, '#automation-form')
    expect(callsTo(f, '/api/admin/settings/automation', 'PUT')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------------------------
describe('WorkspaceAdmin', () => {
  it('saves the agent visibility', async () => {
    const f = stub((_p, init) =>
      init?.method === 'PUT'
        ? json(JSON.parse(init.body as string))
        : json({ agentVisibility: 'all' }),
    )
    const w = mountPage(WorkspaceAdmin)
    await flushPromises()
    expect((w.get('#vis-all').element as HTMLInputElement).checked).toBe(true)
    await w.get('#vis-limited').setValue(true)
    await submit(w, '#workspace-form')
    const body = bodyOf(callsTo(f, '/api/admin/settings/workspace', 'PUT')[0])
    expect(body).toEqual({ agentVisibility: 'assigned_and_unassigned' })
    expect(WorkspaceSettings.safeParse(body).success).toBe(true)
    await expectSavedNoticeClearsOnEdit(w, '#vis-all', 'all')
  })
})

// ---------------------------------------------------------------------------------------------
describe('UserContextAdmin', () => {
  it('needs the admin-permissions acknowledgement before turning on', async () => {
    const f = stub((_p, init) =>
      init?.method === 'PUT'
        ? json({ enabled: true, apiKeySet: true })
        : json({ enabled: false, apiKeySet: false }),
    )
    const w = mountPage(UserContextAdmin)
    await flushPromises()
    expect(w.get('[data-test="uc-warning"]').text()).toBe(tt('userContext.warning'))
    const save = () => w.get('[data-test="save-uc"]')
    await w.get('#uc-enabled').setValue(true)
    await w.get('#uc-key').setValue('admin-key')
    expect(save().attributes('disabled')).toBeDefined()
    expect(w.get('[data-test="uc-ack-required"]').text()).toBe(tt('userContext.ackRequired'))
    await submit(w, '#uc-form')
    expect(callsTo(f, '/api/admin/settings/user-context', 'PUT')).toHaveLength(0)
    await w.get('#uc-ack').setValue(true)
    expect(save().attributes('disabled')).toBeUndefined()
    await submit(w, '#uc-form')
    const body = bodyOf(callsTo(f, '/api/admin/settings/user-context', 'PUT')[0])
    expect(body).toEqual({ enabled: true, apiKey: 'admin-key' })
    expect(UserContextSettings.safeParse(body).success).toBe(true)
    // Now on with a stored key: turning it off needs no acknowledgement and keeps the key.
    expect(w.get('#uc-key').attributes('placeholder')).toBe(tt('settings.secretSet'))
    await w.get('#uc-enabled').setValue(false)
    expect(w.find('#uc-ack').exists()).toBe(false)
    await submit(w, '#uc-form')
    expect(bodyOf(callsTo(f, '/api/admin/settings/user-context', 'PUT')[1])).toEqual({
      enabled: false,
    })
  })

  it('cannot be turned on without a key', async () => {
    stub(() => json({ enabled: false, apiKeySet: false }))
    const w = mountPage(UserContextAdmin)
    await flushPromises()
    await w.get('#uc-enabled').setValue(true)
    await w.get('#uc-ack').setValue(true)
    expect(w.get('[data-test="uc-key-missing"]').text()).toBe(tt('userContext.keyRequired'))
    expect(w.get('[data-test="save-uc"]').attributes('disabled')).toBeDefined()
  })
})

// ---------------------------------------------------------------------------------------------
describe('EmailSettingsAdmin (P4)', () => {
  const notif = {
    linksEnabled: true,
    coalesceSeconds: 120,
    siteName: 'Desk',
    openInSiteUrl: 'https://x.test/',
    defaultLocale: 'zh',
  }
  const email = {
    enabled: false,
    provider: null,
    fromName: '',
    fromAddress: '',
    replyTo: '',
    smtp: null,
    resendApiKeySet: false,
    available: { smtpSecure: ['starttls'], resend: true, cloudflare: false, blockedPorts: [] },
  }
  const handler = (p: string, init?: RequestInit) => {
    if (p === '/api/admin/email/settings') return json(email)
    if (p === '/api/admin/email/notifications')
      return init?.method === 'PUT' ? json(JSON.parse(init.body as string)) : json(notif)
    if (p === '/api/admin/links/revoke') return json({ generation: 1796000000000 })
    return json({})
  }

  it('no longer edits the site name or open-in-site address, but sends them back unchanged', async () => {
    const f = stub(handler)
    const w = mountPage(EmailSettingsAdmin)
    await flushPromises()
    expect(w.find('#site-name').exists()).toBe(false)
    expect(w.find('#open-in-site-url').exists()).toBe(false)
    expect(w.getComponent(RouterLinkStub).props('to')).toBe('/admin/settings/general')
    await w.get('#coalesce-seconds').setValue('30')
    await submit(w, '#notif-form')
    expect(bodyOf(callsTo(f, '/api/admin/email/notifications', 'PUT')[0])).toEqual({
      ...notif,
      coalesceSeconds: 30,
    })
    expect(w.text()).toContain(tt('emailSettings.notifSaved'))
    await w.get('#coalesce-seconds').setValue('40')
    expect(w.text()).not.toContain(tt('emailSettings.notifSaved'))
  })

  it('revokes all email links only after a second confirmation', async () => {
    const f = stub(handler)
    const w = mountPage(EmailSettingsAdmin)
    await flushPromises()
    await w.get('[data-test="revoke-links"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, '/api/admin/links/revoke', 'POST')).toHaveLength(0)
    await w.get('[data-test="revoke-cancel"]').trigger('click')
    expect(w.find('[data-test="revoke-confirm"]').exists()).toBe(false)
    await w.get('[data-test="revoke-links"]').trigger('click')
    await w.get('[data-test="revoke-confirm"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, '/api/admin/links/revoke', 'POST')).toHaveLength(1)
    // The generation is a clock value (max(prev + 1, now)): meaningless to an admin, not shown.
    const result = w.get('[data-test="revoke-result"]').text()
    expect(result).toBe(tt('emailSettings.revokeDone'))
    expect(result).not.toContain('1796000000000')
  })
})

// ---------------------------------------------------------------------------------------------
describe('TeamAdmin (P4)', () => {
  beforeEach(() => {
    auth.user = { id: 'me', email: 'me@x.test', username: 'me', role: 'admin' }
    auth.role = 'admin'
  })
  afterEach(() => {
    auth.user = null
    auth.role = 'user'
  })
  // The server always sends notificationPrefs (defaults, all on, for members who never saved any).
  const ALL_ON = {
    newTicket: true,
    assigned: true,
    userReply: true,
    replies: true,
    slaWarning: true,
  }
  const member = (id: string, userId: string, prefs: Record<string, boolean> = ALL_ON) => ({
    id,
    userId,
    email: `${userId}@x.test`,
    username: userId,
    sub2apiUserId: 1,
    role: 'admin',
    active: true,
    pending: false,
    notificationPrefs: prefs,
  })

  it('greys out the controls on your own row and shows notification preferences', async () => {
    stub(() =>
      json([
        member('m1', 'me'),
        member('m2', 'other', {
          newTicket: true,
          assigned: false,
          userReply: true,
          replies: false,
          slaWarning: true,
        }),
        member('m3', 'quiet', {
          newTicket: false,
          assigned: false,
          userReply: false,
          replies: false,
          slaWarning: false,
        }),
      ]),
    )
    const w = mountPage(TeamAdmin)
    await flushPromises()
    const mine = w.get('[data-test="member-m1"]')
    expect(mine.get('select').attributes('disabled')).toBeDefined()
    expect(mine.get('[data-test="toggle-active"]').attributes('disabled')).toBeDefined()
    expect(mine.get('[data-test="remove-member"]').attributes('disabled')).toBeDefined()
    const other = w.get('[data-test="member-m2"]')
    expect(other.get('select').attributes('disabled')).toBeUndefined()
    expect(other.get('[data-test="remove-member"]').attributes('disabled')).toBeUndefined()
    const prefs = w.get('[data-test="prefs-m2"]').text()
    expect(prefs).toContain(tt('team.prefs.newTicket'))
    expect(prefs).toContain(tt('team.prefs.slaWarning'))
    expect(prefs).not.toContain(tt('team.prefs.assigned'))
    expect(w.get('[data-test="prefs-m3"]').text()).toBe(tt('team.prefsNone'))
  })

  it('shows CANNOT_MODIFY_SELF from the server', async () => {
    stub((_p, init) =>
      init?.method === 'PATCH'
        ? apiError('CANNOT_MODIFY_SELF', 400)
        : json([member('m2', 'other')]),
    )
    const w = mountPage(TeamAdmin)
    await flushPromises()
    await w.get('[data-test="toggle-active"]').trigger('click')
    await flushPromises()
    expect(w.get('.error-text').text()).toBe(tt('errors.CANNOT_MODIFY_SELF'))
  })
})

// ---------------------------------------------------------------------------------------------
describe('CategoriesAdmin (P4)', () => {
  const cat = {
    id: 'c1',
    nameZh: '账单',
    nameEn: 'Billing',
    sort: 0,
    active: true,
    defaultAssigneeId: 'a1',
  }
  const handler = (p: string, init?: RequestInit) => {
    if (p === '/api/agent/assignees')
      return json([{ id: 'a1', username: 'alice', email: 'a@x.test', role: 'agent' }])
    if (init?.method === 'PATCH' && JSON.parse(init.body as string).defaultAssigneeId === 'gone')
      return apiError('INVALID_ASSIGNEE', 422)
    if (init?.method) return json(cat)
    return json([cat])
  }

  it('sets and clears the default assignee', async () => {
    const f = stub(handler)
    const w = mountPage(CategoriesAdmin)
    await flushPromises()
    expect(w.text()).toContain('alice')
    await w.get('button.btn-ghost').trigger('click') // edit
    expect((w.get('#cat-default-assignee').element as HTMLSelectElement).value).toBe('a1')
    await w.get('#cat-default-assignee').setValue('')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(bodyOf(callsTo(f, '/api/admin/categories/c1', 'PATCH')[0])).toMatchObject({
      defaultAssigneeId: null,
    })
    const inputs = w.findAll('input')
    await inputs[0]?.setValue('新')
    await inputs[1]?.setValue('New')
    await w.get('#cat-default-assignee').setValue('a1')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(bodyOf(callsTo(f, '/api/admin/categories', 'POST')[0])).toMatchObject({
      nameEn: 'New',
      defaultAssigneeId: 'a1',
    })
  })
})

// ---------------------------------------------------------------------------------------------
describe('TagsAdmin', () => {
  it('renames and deletes tags; shows TAG_EXISTS', async () => {
    let renameCode: string | null = 'TAG_EXISTS'
    const f = stub((p, init) => {
      if (p === '/api/agent/tags') return json({ items: [{ id: 't1', name: 'Billing' }] })
      if (init?.method === 'PATCH')
        return renameCode ? apiError(renameCode, 409) : json({ id: 't1', name: 'Invoices' })
      return json({ ok: true })
    })
    const confirm = vi.fn().mockReturnValue(false)
    vi.stubGlobal('confirm', confirm)
    const w = mountPage(TagsAdmin)
    await flushPromises()
    expect(w.get('[data-test="tag-t1"]').text()).toContain('Billing')
    await w.get('[data-test="tag-rename"]').trigger('click')
    await w.get('[data-test="tag-name-input"]').setValue(' Invoices ')
    await w.get('[data-test="tag-t1"] form').trigger('submit')
    await flushPromises()
    expect(w.get('.error-text').text()).toBe(tt('errors.TAG_EXISTS'))
    renameCode = null
    await w.get('[data-test="tag-t1"] form').trigger('submit')
    await flushPromises()
    const patches = callsTo(f, '/api/admin/tags/t1', 'PATCH')
    expect(bodyOf(patches[1])).toEqual({ name: 'Invoices' })
    expect(w.find('[data-test="tag-name-input"]').exists()).toBe(false)

    await w.get('[data-test="tag-delete"]').trigger('click')
    expect(confirm).toHaveBeenCalled()
    expect(callsTo(f, '/api/admin/tags/t1', 'DELETE')).toHaveLength(0)
    confirm.mockReturnValue(true)
    await w.get('[data-test="tag-delete"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, '/api/admin/tags/t1', 'DELETE')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------------------------
describe('site branding', () => {
  const site = {
    siteName: 'Acme Help',
    openInSiteUrl: 'https://acme.test/',
    logoUrl: '/api/public/logo?v=abcd1234',
    primaryColor: '#ff6600',
    defaultLocale: 'en',
    turnstileSiteKey: null,
  }
  beforeEach(() => {
    sessionStorage.clear()
    document.documentElement.style.removeProperty('--brand')
  })
  afterEach(() => {
    publicSite.value = null
    auth.user = null
    auth.role = 'user'
  })

  it('writes the theme color into --brand', async () => {
    stub(() => json(site))
    await loadPublicSite(true)
    expect(document.documentElement.style.getPropertyValue('--brand')).toBe('#ff6600')
  })

  it('uses the default language only when the URL has no lang', async () => {
    window.happyDOM.setURL('http://localhost/')
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN')
    applyUiParams(window.location, sessionStorage)
    expect(ui.locale).toBe('zh-CN')
    stub(() => json(site))
    await loadPublicSite(true)
    expect(ui.locale).toBe('en')

    window.happyDOM.setURL('http://localhost/?lang=zh')
    applyUiParams(window.location, sessionStorage)
    await loadPublicSite(true)
    expect(ui.locale).toBe('zh-CN')
    // The URL language is remembered for this tab, so a later load without it keeps it.
    window.happyDOM.setURL('http://localhost/')
    applyUiParams(window.location, sessionStorage)
    await loadPublicSite(true)
    expect(ui.locale).toBe('zh-CN')
    vi.restoreAllMocks()
  })

  it('shows the logo and site name in the page header', async () => {
    window.happyDOM.setURL('http://localhost/')
    stub((p) => (p === '/api/public/site' ? json(site) : json([])))
    auth.user = { id: 'u', email: 'u@x.test', username: 'u', role: 'user' }
    auth.role = 'user'
    await loadPublicSite(true)
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div />' } }],
    })
    await router.push('/')
    const w = mount(App, { global: { plugins: [i18n, router] } })
    await flushPromises()
    expect(w.get('[data-test="site-logo"]').attributes('src')).toBe('/api/public/logo?v=abcd1234')
    expect(w.get('[data-test="site-name"]').text()).toBe('Acme Help')
    expect(document.title).toBe('Acme Help')
  })
})

// ---------------------------------------------------------------------------------------------
describe('router (P4 pages)', () => {
  beforeEach(() => {
    window.happyDOM.setURL('http://localhost/')
  })
  afterEach(() => {
    auth.user = null
    auth.role = 'user'
  })
  const user = { id: 'u', email: 'a@b.c', username: 'a', role: 'user' } as const

  it('settings, tags and audit need admin; stats is open to agents', async () => {
    auth.user = user
    auth.role = 'agent'
    const r = createAppRouter()
    for (const path of [
      '/admin/settings/general',
      '/admin/settings/limits',
      '/admin/settings/sla',
      '/admin/settings/workspace',
      '/admin/settings/user-context',
      '/admin/tags',
      '/admin/audit',
    ]) {
      await r.push(path)
      expect(r.currentRoute.value.path).toBe('/')
    }
    await r.push('/stats')
    expect(r.currentRoute.value.path).toBe('/stats')
    auth.role = 'admin'
    await r.push('/admin/audit')
    expect(r.currentRoute.value.path).toBe('/admin/audit')
    auth.role = 'user'
    await r.push('/stats')
    expect(r.currentRoute.value.path).toBe('/')
  })
})
