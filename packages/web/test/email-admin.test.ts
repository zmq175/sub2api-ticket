import type { EmailSettingsDto, TemplateDto } from '@sub2api-ticket/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { auth } from '../src/auth'
import { i18n } from '../src/i18n'
import EmailOutboxAdmin from '../src/pages/EmailOutboxAdmin.vue'
import EmailSettingsAdmin from '../src/pages/EmailSettingsAdmin.vue'
import EmailTemplatesAdmin from '../src/pages/EmailTemplatesAdmin.vue'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const settings: EmailSettingsDto = {
  enabled: true,
  provider: 'smtp',
  fromName: 'Desk',
  fromAddress: 'desk@x.com',
  replyTo: '',
  smtp: { host: 'smtp.x.com', port: 587, secure: 'starttls', username: 'u', passwordSet: true },
  resendApiKeySet: true,
  available: {
    smtpSecure: ['tls', 'starttls'],
    resend: true,
    cloudflare: false,
    blockedPorts: [25],
  },
}
const notif = {
  linksEnabled: true,
  coalesceSeconds: 120,
  siteName: 'Desk',
  openInSiteUrl: 'https://x.test/',
  defaultLocale: 'zh',
}

afterEach(() => {
  vi.unstubAllGlobals()
  auth.user = null
})

type Handler = (path: string, init?: RequestInit) => Response | undefined
function stub(h: Handler) {
  const f = vi.fn().mockImplementation(async (p: string, init?: RequestInit) => {
    return h(p, init) ?? json({ error: { code: 'NOT_FOUND', message: 'x' } }, 404)
  })
  vi.stubGlobal('fetch', f)
  return f
}
const callsTo = (f: ReturnType<typeof vi.fn>, path: string, method: string) =>
  f.mock.calls.filter(
    (c) => c[0] === path && ((c[1] as RequestInit | undefined)?.method ?? 'GET') === method,
  )
const bodyOf = (c: unknown[]) => JSON.parse((c[1] as RequestInit).body as string)

const settingsHandler: Handler = (p, init) => {
  if (p === '/api/admin/email/settings') return json(settings)
  if (p === '/api/admin/email/notifications') return json(notif)
  void init
  return undefined
}
const mountSettings = () => mount(EmailSettingsAdmin, { global: { plugins: [i18n] } })

describe('EmailSettingsAdmin', () => {
  it('email settings keeps blank password unchanged', async () => {
    const f = stub((p, init) =>
      init?.method === 'PUT' ? json(settings) : settingsHandler(p, init),
    )
    const w = mountSettings()
    await flushPromises()
    const pw = w.get('#smtp-password')
    expect((pw.element as HTMLInputElement).placeholder).toBe(
      i18n.global.t('emailSettings.passwordSet'),
    )
    await w.get('#email-form').trigger('submit')
    await flushPromises()
    const put = callsTo(f, '/api/admin/email/settings', 'PUT')[0] as unknown[]
    const body = bodyOf(put)
    expect('password' in body.smtp).toBe(false)
    expect('resendApiKey' in body).toBe(false)
    expect(body.smtp).toMatchObject({ host: 'smtp.x.com', port: 587, secure: 'starttls' })
  })

  it('sends typed password, and null when cleared', async () => {
    const f = stub((p, init) =>
      init?.method === 'PUT' ? json(settings) : settingsHandler(p, init),
    )
    const w = mountSettings()
    await flushPromises()
    await w.get('#smtp-password').setValue('s3cret')
    await w.get('#resend-key').setValue('re_abc')
    await w.get('#email-form').trigger('submit')
    await flushPromises()
    let body = bodyOf(callsTo(f, '/api/admin/email/settings', 'PUT')[0] as unknown[])
    expect(body.smtp.password).toBe('s3cret')
    expect(body.resendApiKey).toBe('re_abc')
    await w.get('#smtp-password').setValue('')
    await w.get('#resend-key').setValue('')
    await w.get('[data-test="clear-password"]').trigger('click')
    await w.get('[data-test="clear-resend-key"]').trigger('click')
    await w.get('#email-form').trigger('submit')
    await flushPromises()
    body = bodyOf(callsTo(f, '/api/admin/email/settings', 'PUT')[1] as unknown[])
    expect(body.smtp.password).toBeNull()
    expect(body.resendApiKey).toBeNull()
  })

  it('save disabled until loaded', async () => {
    let fail = true
    const f = stub((p, init) => {
      if (init?.method === 'PUT') return json(settings)
      if (fail) return json({ error: { code: 'INTERNAL', message: 'x' } }, 500)
      return settingsHandler(p, init)
    })
    const w = mountSettings()
    await flushPromises()
    expect(w.get('[data-test="save-email"]').attributes('disabled')).toBeDefined()
    expect(w.get('[data-test="save-notif"]').attributes('disabled')).toBeDefined()
    await w.get('#email-form').trigger('submit')
    await flushPromises()
    expect(callsTo(f, '/api/admin/email/settings', 'PUT')).toHaveLength(0)
    fail = false
    await w.get('[data-test="email-retry"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="save-email"]').attributes('disabled')).toBeUndefined()
    expect(w.get('[data-test="save-notif"]').attributes('disabled')).toBeUndefined()
  })

  it('warns that a new host or user name clears the saved password', async () => {
    stub(settingsHandler)
    const w = mountSettings()
    await flushPromises()
    expect(w.find('[data-test="password-reset-hint"]').exists()).toBe(false)
    await w.get('#smtp-host').setValue('smtp.other.com')
    expect(w.get('[data-test="password-reset-hint"]').text()).toBe(
      i18n.global.t('emailSettings.passwordResetOnChange'),
    )
    // typing a new password answers it
    await w.get('#smtp-password').setValue('new')
    expect(w.find('[data-test="password-reset-hint"]').exists()).toBe(false)
    await w.get('#smtp-password').setValue('')
    await w.get('#smtp-host').setValue('smtp.x.com')
    expect(w.find('[data-test="password-reset-hint"]').exists()).toBe(false)
    await w.get('#smtp-username').setValue('someone-else')
    expect(w.find('[data-test="password-reset-hint"]').exists()).toBe(true)
  })

  it('flags a port this runtime blocks', async () => {
    stub(settingsHandler)
    const w = mountSettings()
    await flushPromises()
    expect(w.find('[data-test="port-blocked"]').exists()).toBe(false)
    await w.get('#smtp-port').setValue('25')
    expect(w.get('[data-test="port-blocked"]').text()).toBe(
      i18n.global.t('emailSettings.portBlocked', { port: 25 }),
    )
  })

  it('a fresh SMTP form is STARTTLS on 587; changing encryption moves a default port', async () => {
    stub((p, init) =>
      p === '/api/admin/email/settings'
        ? json({ ...settings, provider: null, enabled: false, smtp: null })
        : settingsHandler(p, init),
    )
    const w = mountSettings()
    await flushPromises()
    const port = () => (w.get('#smtp-port').element as HTMLInputElement).value
    expect((w.get('#smtp-secure').element as HTMLSelectElement).value).toBe('starttls')
    expect(port()).toBe('587')
    await w.get('#smtp-secure').setValue('tls')
    expect(port()).toBe('465')
    await w.get('#smtp-secure').setValue('starttls')
    expect(port()).toBe('587')
    await w.get('#smtp-port').setValue('')
    await w.get('#smtp-secure').setValue('tls')
    expect(port()).toBe('465')
    // a custom port is left alone
    await w.get('#smtp-port').setValue('2525')
    await w.get('#smtp-secure').setValue('starttls')
    expect(port()).toBe('2525')
  })

  it('loading stored settings never rewrites the stored port', async () => {
    stub((p, init) =>
      p === '/api/admin/email/settings'
        ? json({ ...settings, smtp: { ...settings.smtp, secure: 'tls', port: 587 } })
        : settingsHandler(p, init),
    )
    const w = mountSettings()
    await flushPromises()
    expect((w.get('#smtp-port').element as HTMLInputElement).value).toBe('587')
    expect((w.get('#smtp-secure').element as HTMLSelectElement).value).toBe('tls')
  })

  it('greys out unavailable transports and offers only available smtp security', async () => {
    stub(settingsHandler)
    const w = mountSettings()
    await flushPromises()
    expect(w.get('#provider-cloudflare').attributes('disabled')).toBeDefined()
    expect(w.get('#provider-resend').attributes('disabled')).toBeUndefined()
    const opts = w.findAll('#smtp-secure option').map((o) => o.attributes('value'))
    expect(opts).toEqual(['tls', 'starttls'])
  })

  it('shows a stored but unsupported smtp security as a disabled selected option', async () => {
    stub((p, init) =>
      p === '/api/admin/email/settings'
        ? json({ ...settings, smtp: { ...settings.smtp, secure: 'none' } })
        : settingsHandler(p, init),
    )
    const w = mountSettings()
    await flushPromises()
    const sel = w.get('#smtp-secure').element as HTMLSelectElement
    expect(sel.value).toBe('none')
    const opt = w.findAll('#smtp-secure option').find((o) => o.attributes('value') === 'none')
    expect(opt?.attributes('disabled')).toBeDefined()
    expect(opt?.text()).toContain(i18n.global.t('emailSettings.secureUnsupported'))
  })

  it('test send shows server reason', async () => {
    auth.user = { id: 'a', email: 'admin@x.com', username: 'a', role: 'admin' }
    const f = stub((p, init) => {
      if (p === '/api/admin/email/test')
        return json({ error: { code: 'EMAIL_SEND_FAILED', message: '535 bad credentials' } }, 502)
      return settingsHandler(p, init)
    })
    const w = mountSettings()
    await flushPromises()
    expect((w.get('#test-to').element as HTMLInputElement).value).toBe('admin@x.com')
    await w.get('[data-test="send-test"]').trigger('click')
    await flushPromises()
    expect(bodyOf(callsTo(f, '/api/admin/email/test', 'POST')[0] as unknown[])).toEqual({
      to: 'admin@x.com',
    })
    expect(w.get('[data-test="test-result"]').text()).toContain('535 bad credentials')
  })

  it('saves notification settings', async () => {
    const f = stub((p, init) =>
      init?.method === 'PUT' ? json({ ...notif, coalesceSeconds: 30 }) : settingsHandler(p, init),
    )
    const w = mountSettings()
    await flushPromises()
    await w.get('#coalesce-seconds').setValue('30')
    await w.get('#notif-form').trigger('submit')
    await flushPromises()
    expect(bodyOf(callsTo(f, '/api/admin/email/notifications', 'PUT')[0] as unknown[])).toEqual({
      ...notif,
      coalesceSeconds: 30,
    })
  })
})

const tpl = (over: Partial<TemplateDto> = {}): TemplateDto => ({
  kind: 'ticket_created',
  locale: 'zh',
  subject: 'S {ticket}',
  body: 'B',
  isDefault: true,
  variables: ['ticket', 'link'],
  ...over,
})

describe('EmailTemplatesAdmin', () => {
  it('template preview renders sandboxed', async () => {
    stub((p, init) => {
      if (p === '/api/admin/email/templates') return json([tpl(), tpl({ locale: 'en' })])
      if (p.endsWith('/preview') && init?.method === 'POST')
        return json({ subject: 'Hi', html: '<b>hello</b><script>x()</script>', text: 'hello text' })
      return undefined
    })
    const w = mount(EmailTemplatesAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.text()).toContain('ticket')
    await w.get('[data-test="preview"]').trigger('click')
    await flushPromises()
    const fr = w.get('iframe[data-test="preview-frame"]')
    expect(fr.attributes('sandbox')).toBe('')
    expect(fr.attributes('srcdoc')).toContain('<b>hello</b>')
    expect(w.get('[data-test="preview-text"]').text()).toContain('hello text')
  })

  it.each([
    ['zh-CN', '工单编号', '为本次服务评分的链接'],
    ['en', 'Ticket number', 'Link to rate this ticket'],
  ] as const)('describes each variable in %s', async (locale, ticketNo, ratingLink) => {
    i18n.global.locale.value = locale
    stub((p) =>
      p === '/api/admin/email/templates'
        ? json([tpl({ variables: ['ticket.no', 'rating.link', 'custom.thing'] })])
        : undefined,
    )
    const w = mount(EmailTemplatesAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    const rows = w.findAll('[data-test="variable-row"]').map((r) => r.text())
    expect(rows[0]).toContain('ticket.no')
    expect(rows[0]).toContain(ticketNo)
    expect(rows[1]).toContain(ratingLink)
    // an unknown name is listed without a description
    expect(rows[2]?.trim()).toBe('custom.thing')
    i18n.global.locale.value = 'zh-CN'
  })

  it('explains {{#if}} sections where a reply can be quoted', async () => {
    stub((p) =>
      p === '/api/admin/email/templates'
        ? json([tpl({ kind: 'ticket_resolved', variables: ['link', 'reply.excerpt'] })])
        : undefined,
    )
    const w = mount(EmailTemplatesAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    const hint = w.get('[data-test="sections-hint"]').text()
    expect(hint).toContain('{{#if reply.excerpt}}')
    expect(hint).toContain('{{/if}}')
  })

  it('reset asks for confirmation', async () => {
    const f = stub((p, init) => {
      if (p === '/api/admin/email/templates') return json([tpl({ isDefault: false })])
      if (init?.method === 'DELETE') return json(tpl())
      return undefined
    })
    const confirm = vi.fn().mockReturnValue(false)
    vi.stubGlobal('confirm', confirm)
    window.confirm = confirm
    const w = mount(EmailTemplatesAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('[data-test="reset"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, '/api/admin/email/templates/ticket_created/zh', 'DELETE')).toHaveLength(0)
    confirm.mockReturnValue(true)
    await w.get('[data-test="reset"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, '/api/admin/email/templates/ticket_created/zh', 'DELETE')).toHaveLength(1)
  })

  it('saves edited subject and body', async () => {
    const f = stub((p, init) => {
      if (p === '/api/admin/email/templates') return json([tpl()])
      if (init?.method === 'PUT') return json(tpl({ subject: 'New', isDefault: false }))
      return undefined
    })
    const w = mount(EmailTemplatesAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('#tpl-subject').setValue('New')
    await w.get('[data-test="save-template"]').trigger('click')
    await flushPromises()
    expect(
      bodyOf(callsTo(f, '/api/admin/email/templates/ticket_created/zh', 'PUT')[0] as unknown[]),
    ).toEqual({ subject: 'New', body: 'B' })
  })
})

describe('EmailOutboxAdmin', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'o1',
    toEmail: 'u@x.com',
    subject: 'Subj',
    kind: 'agent_replied',
    ticketNumber: 3,
    status: 'failed',
    attempts: 6,
    lastError: 'boom',
    nextAttemptAt: null,
    createdAt: 1,
    sentAt: null,
    ...over,
  })
  it('outbox resend updates the row', async () => {
    const f = stub((p, init) => {
      if (p.startsWith('/api/admin/email/outbox?')) return json({ items: [row()], total: 1 })
      if (p === '/api/admin/email/outbox/o1/resend' && init?.method === 'POST')
        return json(row({ status: 'pending', attempts: 0, lastError: null }))
      return undefined
    })
    const w = mount(EmailOutboxAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    expect(w.text()).toContain('boom')
    await w.get('[data-test="resend"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, '/api/admin/email/outbox/o1/resend', 'POST')).toHaveLength(1)
    expect(w.text()).not.toContain('boom')
    expect(w.find('[data-test="resend"]').exists()).toBe(false)
  })

  it('resend all failed asks first, re-queues and reloads the list', async () => {
    let failed = true
    const f = stub((p, init) => {
      if (p.startsWith('/api/admin/email/outbox?'))
        return json({ items: [row({ status: failed ? 'failed' : 'pending' })], total: 1 })
      if (p === '/api/admin/email/outbox/resend-failed' && init?.method === 'POST') {
        failed = false
        return json({ count: 3 })
      }
      return undefined
    })
    const confirm = vi.fn().mockReturnValue(false)
    vi.stubGlobal('confirm', confirm)
    window.confirm = confirm
    const w = mount(EmailOutboxAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('[data-test="resend-failed"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, '/api/admin/email/outbox/resend-failed', 'POST')).toHaveLength(0)
    confirm.mockReturnValue(true)
    const loads = f.mock.calls.filter((c) =>
      String(c[0]).startsWith('/api/admin/email/outbox?'),
    ).length
    await w.get('[data-test="resend-failed"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, '/api/admin/email/outbox/resend-failed', 'POST')).toHaveLength(1)
    expect(w.get('[data-test="resend-failed-result"]').text()).toBe(
      i18n.global.t('emailOutbox.resendFailedDone', { n: 3 }),
    )
    expect(
      f.mock.calls.filter((c) => String(c[0]).startsWith('/api/admin/email/outbox?')).length,
    ).toBe(loads + 1)
    expect(w.find('[data-test="resend"]').exists()).toBe(false)
  })

  it('filters by status and resets to page 1', async () => {
    const f = stub((p) =>
      p.startsWith('/api/admin/email/outbox?') ? json({ items: [], total: 0 }) : undefined,
    )
    const w = mount(EmailOutboxAdmin, { global: { plugins: [i18n] } })
    await flushPromises()
    await w.get('#outbox-status').setValue('failed')
    await flushPromises()
    const last = f.mock.calls.at(-1)?.[0] as string
    expect(last).toContain('status=failed')
    await w.get('#outbox-status').setValue('')
    await flushPromises()
    expect(f.mock.calls.at(-1)?.[0] as string).not.toContain('status')
    expect(last).toContain('page=1')
  })
})
