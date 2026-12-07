import { type BackupDto, BackupSettings } from '@sub2api-ticket/shared'
import { flushPromises, mount, RouterLinkStub, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import App from '../src/App.vue'
import { auth } from '../src/auth'
import { backupDocUrl, formatBytes } from '../src/backups'
import { i18n } from '../src/i18n'
import BackupsAdmin from '../src/pages/BackupsAdmin.vue'
import { createAppRouter } from '../src/router'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const apiError = (code: string, status: number) => json({ error: { code, message: 'x' } }, status)

type Handler = (path: string, init: RequestInit) => Response | undefined
function stub(handler: Handler) {
  const f = vi.fn().mockImplementation(async (p: string, init: RequestInit = {}) => {
    const r = handler(p, init)
    if (r) return r
    if (p === '/api/admin/settings/backup') return json(settings)
    if (p === '/api/admin/settings/general') return json({ timezone: 'Asia/Shanghai' })
    return json({})
  })
  vi.stubGlobal('fetch', f)
  return f
}
const method = (init: unknown) => (init as RequestInit | undefined)?.method ?? 'GET'
const callsTo = (f: ReturnType<typeof vi.fn>, path: string, m = 'GET') =>
  f.mock.calls.filter((c) => c[0] === path && method(c[1]) === m)
const bodyOf = (call: unknown[] | undefined) =>
  JSON.parse(((call?.[1] ?? {}) as RequestInit).body as string)
/** happy-dom has no window.confirm: stub it (unstubbed by vi.unstubAllGlobals). */
const stubConfirm = (answer: boolean) => {
  const f = vi.fn((_message?: string) => answer)
  vi.stubGlobal('confirm', f)
  return f
}
const tt = (key: string, args?: Record<string, unknown>) =>
  args ? i18n.global.t(key, args) : i18n.global.t(key)
const mountPage = () =>
  mount(BackupsAdmin, { global: { plugins: [i18n], stubs: { RouterLink: RouterLinkStub } } })

const settings: BackupSettings = {
  enabled: true,
  time: '03:00',
  keep: 30,
  includeAttachments: false,
}

const backup = (over: Partial<BackupDto> = {}): BackupDto => ({
  id: '0190a000-0000-7000-8000-000000000001',
  status: 'done',
  trigger: 'schedule',
  includeAttachments: false,
  createdAt: Date.UTC(2026, 11, 1, 3, 0),
  startedAt: Date.UTC(2026, 11, 1, 3, 0),
  finishedAt: Date.UTC(2026, 11, 1, 3, 20),
  createdBy: null,
  appVersion: '0.1.0',
  schemaVersion: 6,
  sizeBytes: 1536,
  progress: { table: null, rows: 0, attachments: 0 },
  summary: {
    tables: { users: 3, tickets: 10, messages: 40 },
    attachments: { count: 2, bytes: 2048, missing: 0 },
  },
  error: null,
  ...over,
})

const LIST = '/api/admin/backups'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
  i18n.global.locale.value = 'en'
})

// ---------------------------------------------------------------------------------------------
describe('backups helpers', () => {
  it('picks the manual by locale', () => {
    expect(backupDocUrl('zh-CN', 'cloudflare-free-plan')).toBe(
      'https://github.com/zmq175/sub2api-ticket/blob/main/docs/zh-CN/backup-restore.md#cloudflare-free-plan',
    )
    expect(backupDocUrl('en', 'cloudflare-free-plan')).toBe(
      'https://github.com/zmq175/sub2api-ticket/blob/main/docs/backup-restore.md#cloudflare-free-plan',
    )
    expect(backupDocUrl('en')).toBe(
      'https://github.com/zmq175/sub2api-ticket/blob/main/docs/backup-restore.md',
    )
  })

  it('formats sizes', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(20 * 1024 * 1024)).toBe('20 MB')
  })
})

// ---------------------------------------------------------------------------------------------
describe('BackupsAdmin list', () => {
  it('shows time, source, status, progress, size, rows and attachments', async () => {
    const running = backup({
      id: 'b2',
      status: 'running',
      trigger: 'manual',
      createdBy: { id: 'a', name: 'alice' },
      finishedAt: null,
      sizeBytes: 0,
      progress: { table: 'messages', rows: 1200, attachments: 0 },
      summary: null,
    })
    stub((p) => (p === LIST ? json({ items: [running, backup()] }) : undefined))
    const w = mountPage()
    await flushPromises()
    const rows = w.findAll('[data-test="backup-row"]')
    expect(rows).toHaveLength(2)
    const [r0, r1] = rows.map((r) => r.text())
    expect(r0).toContain(tt('backups.manualBy', { name: 'alice' }))
    expect(r0).toContain(tt('backups.status.running'))
    expect(r0).toContain(tt('backups.progress', { table: 'messages', rows: 1200 }))
    expect(r1).toContain(tt('backups.trigger.schedule'))
    expect(r1).toContain(tt('backups.status.done'))
    expect(r1).toContain('1.5 KB')
    expect(rows[1]?.get('[data-test="backup-rows"]').text()).toBe('53')
    expect(rows[1]?.get('[data-test="backup-attachments"]').text()).toBe('2')
    expect(r1).toMatch(/2026/)
    // Only finished backups can be downloaded.
    expect(rows[0]?.find('[data-test="backup-download"]').exists()).toBe(false)
    expect(rows[1]?.find('[data-test="backup-download"]').exists()).toBe(true)
    w.unmount()
  })

  it('shows the fixed notice with the manual for the current locale', async () => {
    stub((p) => (p === LIST ? json({ items: [] }) : undefined))
    const w = mountPage()
    await flushPromises()
    const notice = w.get('[data-test="backup-notice"]')
    expect(notice.text()).toContain(tt('backups.notice'))
    expect(notice.get('a').attributes('href')).toBe(
      'https://github.com/zmq175/sub2api-ticket/blob/main/docs/backup-restore.md',
    )
    i18n.global.locale.value = 'zh-CN'
    await flushPromises()
    expect(w.get('[data-test="backup-notice"] a').attributes('href')).toBe(
      'https://github.com/zmq175/sub2api-ticket/blob/main/docs/zh-CN/backup-restore.md',
    )
    expect(w.get('[data-test="backup-notice"]').text()).toContain('APP_SECRET')
    w.unmount()
  })

  it.each(['CPU_LIMIT', 'TIMEOUT'] as const)(
    'explains a %s failure and links the Free-plan guide by locale',
    async (code) => {
      const failed = backup({ status: 'failed', error: { code, message: 'boom' }, summary: null })
      stub((p) => (p === LIST ? json({ items: [failed] }) : undefined))
      const w = mountPage()
      await flushPromises()
      const note = w.get('[data-test="backup-failure"]')
      expect(note.text()).toContain(tt(`backups.failure.${code}`))
      expect(note.get('a').attributes('href')).toBe(
        'https://github.com/zmq175/sub2api-ticket/blob/main/docs/backup-restore.md#cloudflare-free-plan',
      )
      i18n.global.locale.value = 'zh-CN'
      await flushPromises()
      expect(w.get('[data-test="backup-failure"] a').attributes('href')).toBe(
        'https://github.com/zmq175/sub2api-ticket/blob/main/docs/zh-CN/backup-restore.md#cloudflare-free-plan',
      )
      w.unmount()
    },
  )

  it('shows the message of a STEP_FAILED failure without the Free-plan guide', async () => {
    const failed = backup({
      status: 'failed',
      error: { code: 'STEP_FAILED', message: 'disk full' },
      summary: null,
    })
    stub((p) => (p === LIST ? json({ items: [failed] }) : undefined))
    const w = mountPage()
    await flushPromises()
    const note = w.get('[data-test="backup-failure"]')
    expect(note.text()).toContain(tt('backups.failure.STEP_FAILED', { message: 'disk full' }))
    expect(note.find('a').exists()).toBe(false)
    w.unmount()
  })
})

// ---------------------------------------------------------------------------------------------
describe('BackupsAdmin polling', () => {
  let visibility: DocumentVisibilityState = 'visible'
  const setVisibility = (v: DocumentVisibilityState) => {
    visibility = v
    document.dispatchEvent(new Event('visibilitychange'))
  }
  beforeEach(() => {
    visibility = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  })
  afterEach(() => {
    delete (document as { visibilityState?: unknown }).visibilityState
  })

  it('polls every 5 s while a backup is queued or running, then stops', async () => {
    let items = [backup({ status: 'queued', summary: null })]
    const f = stub((p) => (p === LIST ? json({ items }) : undefined))
    const lists = () => callsTo(f, LIST).length
    const w = mountPage()
    await flushPromises()
    expect(lists()).toBe(1)
    vi.advanceTimersByTime(4_999)
    await flushPromises()
    expect(lists()).toBe(1)
    vi.advanceTimersByTime(1)
    await flushPromises()
    expect(lists()).toBe(2)
    items = [backup({ status: 'running', summary: null })]
    vi.advanceTimersByTime(5_000)
    await flushPromises()
    expect(lists()).toBe(3)
    items = [backup()]
    vi.advanceTimersByTime(5_000)
    await flushPromises()
    expect(lists()).toBe(4)
    // Nothing active any more: no further requests.
    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(lists()).toBe(4)
    w.unmount()
  })

  it('keeps polling while a deleted backup is being removed, until it is gone', async () => {
    let items = [backup({ status: 'deleting' })]
    const f = stub((p) => (p === LIST ? json({ items }) : undefined))
    const lists = () => callsTo(f, LIST).length
    const w = mountPage()
    await flushPromises()
    // Deleting does not block a new backup.
    expect(w.get('[data-test="backup-now"]').attributes('disabled')).toBeUndefined()
    vi.advanceTimersByTime(5_000)
    await flushPromises()
    expect(lists()).toBe(2)
    items = []
    vi.advanceTimersByTime(5_000)
    await flushPromises()
    expect(lists()).toBe(3)
    expect(w.findAll('[data-test="backup-row"]')).toHaveLength(0)
    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(lists()).toBe(3)
    w.unmount()
  })

  it('does not poll without active backups', async () => {
    const f = stub((p) => (p === LIST ? json({ items: [backup()] }) : undefined))
    const w = mountPage()
    await flushPromises()
    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(callsTo(f, LIST)).toHaveLength(1)
    w.unmount()
  })

  it('pauses in a hidden tab, refreshes when visible again, and stops on unmount', async () => {
    const f = stub((p) =>
      p === LIST ? json({ items: [backup({ status: 'running', summary: null })] }) : undefined,
    )
    const lists = () => callsTo(f, LIST).length
    const w = mountPage()
    await flushPromises()
    expect(lists()).toBe(1)
    setVisibility('hidden')
    vi.advanceTimersByTime(60_000)
    await flushPromises()
    expect(lists()).toBe(1)
    setVisibility('visible')
    await flushPromises()
    expect(lists()).toBe(2)
    vi.advanceTimersByTime(5_000)
    await flushPromises()
    expect(lists()).toBe(3)
    w.unmount()
    vi.advanceTimersByTime(60_000)
    setVisibility('hidden')
    setVisibility('visible')
    await flushPromises()
    expect(lists()).toBe(3)
  })
})

// ---------------------------------------------------------------------------------------------
describe('BackupsAdmin actions', () => {
  it('backs up now with or without attachments and starts polling', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const queued = backup({ id: 'new', status: 'queued', trigger: 'manual', summary: null })
    let items: BackupDto[] = []
    const f = stub((p, init) => {
      if (p === LIST && init.method === 'POST') {
        items = [queued]
        return json(queued, 202)
      }
      if (p === LIST) return json({ items })
      return undefined
    })
    const w = mountPage()
    await flushPromises()
    await w.get('#bk-now-attachments').setValue(true)
    await w.get('[data-test="backup-now"]').trigger('click')
    await flushPromises()
    const posts = callsTo(f, LIST, 'POST')
    expect(posts).toHaveLength(1)
    expect(bodyOf(posts[0])).toEqual({ includeAttachments: true })
    expect(w.findAll('[data-test="backup-row"]')).toHaveLength(1)
    expect(w.get('[data-test="backup-row"]').text()).toContain(tt('backups.status.queued'))
    // A job is queued: a second one cannot be started.
    expect(w.get('[data-test="backup-now"]').attributes('disabled')).toBeDefined()
    const before = callsTo(f, LIST).length
    vi.advanceTimersByTime(5_000)
    await flushPromises()
    expect(callsTo(f, LIST).length).toBe(before + 1)

    items = [{ ...queued, status: 'running' }]
    vi.advanceTimersByTime(5_000)
    await flushPromises()
    expect(w.get('[data-test="backup-now"]').attributes('disabled')).toBeDefined()
    items = [{ ...queued, status: 'done' }]
    vi.advanceTimersByTime(5_000)
    await flushPromises()
    expect(w.get('[data-test="backup-now"]').attributes('disabled')).toBeUndefined()

    await w.get('#bk-now-attachments').setValue(false)
    await w.get('[data-test="backup-now"]').trigger('click')
    await flushPromises()
    expect(bodyOf(callsTo(f, LIST, 'POST')[1])).toEqual({ includeAttachments: false })
    w.unmount()
  })

  it('shows BACKUP_RUNNING on 409', async () => {
    stub((p, init) => {
      if (p === LIST && init.method === 'POST') return apiError('BACKUP_RUNNING', 409)
      if (p === LIST) return json({ items: [] })
      return undefined
    })
    const w = mountPage()
    await flushPromises()
    await w.get('[data-test="backup-now"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="backup-error"]').text()).toBe(tt('errors.BACKUP_RUNNING'))
    w.unmount()
  })

  it('downloads through a signed link and a navigation, not a blob', async () => {
    const assign = vi.fn()
    vi.spyOn(window.location, 'assign').mockImplementation(assign)
    const createObjectURL = vi.spyOn(URL, 'createObjectURL')
    const id = backup().id
    const link = `/api/backup-download/${id}?u=a&exp=1&sig=s`
    const f = stub((p, init) => {
      if (p === `${LIST}/${id}/download-link` && init.method === 'POST')
        return json({ url: link, expiresAt: 1 })
      if (p === LIST) return json({ items: [backup()] })
      return undefined
    })
    const w = mountPage()
    await flushPromises()
    await w.get('[data-test="backup-download"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, `${LIST}/${id}/download-link`, 'POST')).toHaveLength(1)
    expect(assign).toHaveBeenCalledWith(link)
    // The archive itself is never fetched by the page.
    expect(f.mock.calls.some((c) => String(c[0]).startsWith('/api/backup-download/'))).toBe(false)
    expect(createObjectURL).not.toHaveBeenCalled()
    w.unmount()
  })

  it('shows the error when the download link is refused', async () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    const id = backup().id
    stub((p, init) => {
      if (p === `${LIST}/${id}/download-link` && init.method === 'POST')
        return apiError('BACKUP_NOT_READY', 409)
      if (p === LIST) return json({ items: [backup()] })
      return undefined
    })
    const w = mountPage()
    await flushPromises()
    await w.get('[data-test="backup-download"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="backup-error"]').text()).toBe(tt('errors.BACKUP_NOT_READY'))
    expect(assign).not.toHaveBeenCalled()
    w.unmount()
  })

  it('deletes only after confirmation', async () => {
    const id = backup().id
    let items = [backup()]
    const f = stub((p, init) => {
      if (p === `${LIST}/${id}` && init.method === 'DELETE') {
        items = [backup({ status: 'deleting' })]
        return json({ ok: true }, 202)
      }
      if (p === LIST) return json({ items })
      return undefined
    })
    const confirm = stubConfirm(false)
    const w = mountPage()
    await flushPromises()
    await w.get('[data-test="backup-delete"]').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledWith(tt('backups.deleteConfirm'))
    expect(callsTo(f, `${LIST}/${id}`, 'DELETE')).toHaveLength(0)
    confirm.mockReturnValue(true)
    await w.get('[data-test="backup-delete"]').trigger('click')
    await flushPromises()
    expect(callsTo(f, `${LIST}/${id}`, 'DELETE')).toHaveLength(1)
    expect(w.get('[data-test="backup-row"]').text()).toContain(tt('backups.status.deleting'))
    w.unmount()
  })
})

// ---------------------------------------------------------------------------------------------
describe('BackupsAdmin schedule settings', () => {
  const handler: Handler = (p, init) => {
    if (p === LIST) return json({ items: [] })
    if (p === '/api/admin/settings/backup' && init.method === 'PUT')
      return json(JSON.parse(init.body as string))
    return undefined
  }
  const submit = async (w: VueWrapper) => {
    await w.get('#backup-settings-form').trigger('submit')
    await flushPromises()
  }

  it('loads, shows the general time zone and saves a schema-valid body', async () => {
    const f = stub(handler)
    const w = mountPage()
    await flushPromises()
    expect((w.get('#bk-time').element as HTMLInputElement).value).toBe('03:00')
    expect(w.get('[data-test="backup-timezone"]').text()).toBe(
      tt('backups.timezone', { tz: 'Asia/Shanghai' }),
    )
    await w.get('#bk-enabled').setValue(false)
    await w.get('#bk-time').setValue('22:30')
    await w.get('#bk-keep').setValue('7')
    await w.get('#bk-attachments').setValue(true)
    await submit(w)
    const body = bodyOf(callsTo(f, '/api/admin/settings/backup', 'PUT')[0])
    expect(body).toEqual({ enabled: false, time: '22:30', keep: 7, includeAttachments: true })
    expect(BackupSettings.safeParse(body).success).toBe(true)
    expect(w.find('[data-test="saved"]').exists()).toBe(true)
    await w.get('#bk-keep').setValue('8')
    expect(w.find('[data-test="saved"]').exists()).toBe(false)
    w.unmount()
  })

  it.each([
    ['#bk-keep', '0'],
    ['#bk-keep', '366'],
    ['#bk-keep', '2.5'],
    ['#bk-time', '24:00'],
  ])('rejects %s = %s without calling the server', async (sel, value) => {
    const f = stub(handler)
    const w = mountPage()
    await flushPromises()
    await w.get(sel).setValue(value)
    await submit(w)
    expect(callsTo(f, '/api/admin/settings/backup', 'PUT')).toHaveLength(0)
    expect(w.get('[data-test="form-error"]').text()).toBeTruthy()
    w.unmount()
  })
})

// ---------------------------------------------------------------------------------------------
describe('backup and retention routes and navigation', () => {
  beforeEach(() => window.happyDOM.setURL('http://localhost/'))
  afterEach(() => {
    auth.user = null
    auth.role = 'user'
  })
  const user = { id: 'u', email: 'a@b.c', username: 'a', role: 'admin' } as const

  it('are admin only', async () => {
    stub(() => json({ items: [] }))
    auth.user = user
    auth.role = 'agent'
    const r = createAppRouter()
    for (const path of ['/admin/backups', '/admin/settings/retention']) {
      await r.push(path)
      expect(r.currentRoute.value.path).toBe('/')
    }
    auth.role = 'admin'
    for (const path of ['/admin/backups', '/admin/settings/retention']) {
      await r.push(path)
      expect(r.currentRoute.value.path).toBe(path)
    }
  })

  it('appear under a Data group in the admin sidebar only', async () => {
    stub(() => json({}))
    auth.user = user
    auth.role = 'admin'
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:p(.*)*', component: { template: '<div />' } }],
    })
    await router.push('/admin/backups')
    const w = mount(App, { global: { plugins: [i18n, router] } })
    await flushPromises()
    const nav = w.get('[data-test="admin-nav"]')
    expect(nav.text()).toContain(tt('nav.groupData'))
    const hrefs = nav.findAll('a').map((a) => a.attributes('href'))
    expect(hrefs).toEqual(expect.arrayContaining(['/admin/backups', '/admin/settings/retention']))
    auth.role = 'agent'
    await flushPromises()
    expect(w.find('[data-test="admin-nav"]').exists()).toBe(false)
    expect(w.findAll('nav a').map((a) => a.attributes('href'))).not.toContain('/admin/backups')
    w.unmount()
  })
})
