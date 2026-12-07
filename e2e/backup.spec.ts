import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { type APIRequestContext, expect, type Page, test } from '@playwright/test'
import { type Auth, authFor, ensureTeamMember, TICKET } from './setup'

// Backups end to end: the admin page, a real download restored with `restore --check`, the
// download link's signature and the admin-only API, and the "keep" setting. Runs after the other
// specs (own project, playwright.config.ts) so the archive holds their tickets.
const MOCK = 'http://localhost:4100'
const CLI = fileURLToPath(new URL('../packages/server/dist/cli.js', import.meta.url))
/** Same value as the ticket server's APP_SECRET in playwright.config.ts: restore checks it. */
const APP_SECRET = 'e2e-secret-e2e-secret-e2e-secret-0123456789'
const KEEP = 2
// The scheduler ticks every second and the backup job runs every 5th tick; a small database
// finishes in one tick, so 60 s leaves plenty of room.
const BACKUP_DONE_MS = 60_000

type Backup = {
  id: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'deleting'
  sizeBytes: number
  summary: { tables: Record<string, number> } | null
}
type Settings = { enabled: boolean; time: string; keep: number; includeAttachments: boolean }

let admin: Auth
let original: Settings | undefined

test.describe.configure({ mode: 'serial' })
test.use({ locale: 'zh-CN', acceptDownloads: true })

async function listBackups(request: APIRequestContext): Promise<Backup[]> {
  const res = await request.get(`${TICKET}/api/admin/backups`, { headers: admin })
  expect(res.ok()).toBeTruthy()
  return ((await res.json()) as { items: Backup[] }).items
}

/** Waits until no backup is queued, running or being deleted (a scheduled one may be under way). */
async function settled(request: APIRequestContext): Promise<Backup[]> {
  let items: Backup[] = []
  await expect
    .poll(
      async () => {
        items = await listBackups(request)
        return items.filter((b) => b.status !== 'done' && b.status !== 'failed').length
      },
      { timeout: BACKUP_DONE_MS, intervals: [500] },
    )
    .toBe(0)
  return items
}

async function openBackups(page: Page) {
  await page.goto(`${MOCK}/custom/1?as=admin-token`)
  const frame = page.frameLocator('#ticket')
  await frame.getByRole('link', { name: '设置', exact: true }).click()
  await frame.getByRole('link', { name: '备份', exact: true }).click()
  await expect(frame.getByRole('heading', { name: '备份', exact: true })).toBeVisible()
  return frame
}

test.beforeAll(async ({ request }) => {
  admin = await authFor(request, 'admin-token')
  await ensureTeamMember(request, admin, { email: 'agent@e2e.test', role: 'agent' })
  const res = await request.get(`${TICKET}/api/admin/settings/backup`, { headers: admin })
  expect(res.ok()).toBeTruthy()
  original = (await res.json()) as Settings
})

// Put the schedule settings back for anything that runs later against the same server.
test.afterAll(async ({ request }) => {
  if (!original) return
  const res = await request.put(`${TICKET}/api/admin/settings/backup`, {
    headers: admin,
    data: original,
  })
  expect(res.ok()).toBeTruthy()
})

test('admin backs up from the page, downloads it, and restore --check accepts it', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(3 * BACKUP_DONE_MS)
  await settled(request)
  const frame = await openBackups(page)

  // Keep 2 backups. The daily schedule is switched off so only this spec's backups count: with
  // it on, pruning today's scheduled backup lets the scheduler create it again.
  await expect(frame.locator('#bk-keep')).toHaveValue(/\d+/)
  await frame.locator('#bk-keep').fill(String(KEEP))
  await frame.locator('#bk-enabled').uncheck()
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/admin/settings/backup') && r.request().method() === 'PUT',
  )
  await frame.locator('[data-test="save-backup-settings"]').click()
  expect((await saved).ok()).toBeTruthy()

  const created = page.waitForResponse(
    (r) => r.url().endsWith('/api/admin/backups') && r.request().method() === 'POST',
  )
  await frame.locator('[data-test="backup-now"]').click()
  const createdRes = await created
  expect(createdRes.status()).toBe(202)
  const id = ((await createdRes.json()) as Backup).id

  // Newest first; the page keeps polling while the job is queued or running.
  const row = frame.locator('[data-test="backup-row"]').first()
  await expect(row).toContainText('手动（root）')
  await expect(row).toContainText('已完成', { timeout: BACKUP_DONE_MS })

  const download = page.waitForEvent('download')
  await row.locator('[data-test="backup-download"]').click()
  const file = testInfo.outputPath((await download).suggestedFilename())
  expect(file).toMatch(/sub2api-ticket-backup-\d{8}-\d{6}-[0-9a-f]{8}\.tar\.gz$/)
  expect(file).toContain(id.slice(0, 8))
  await (await download).saveAs(file)

  const { stdout } = await promisify(execFile)('node', [CLI, 'restore', file, '--check'], {
    env: { PATH: process.env.PATH ?? '', APP_SECRET },
  })
  const report = JSON.parse(stdout) as {
    ok: boolean
    backupId: string
    tables: Record<string, { rows: number }>
  }
  expect(report.ok).toBe(true)
  expect(report.backupId).toBe(id)
  expect(report.tables.tickets?.rows).toBeGreaterThanOrEqual(1)
})

test('the download needs a signed link; backups are admin only', async ({ request }) => {
  const done = (await listBackups(request)).find((b) => b.status === 'done')
  expect(done).toBeDefined()
  const id = done?.id ?? ''

  // The signed link works without any session, with the contract's headers.
  const link = await request.post(`${TICKET}/api/admin/backups/${id}/download-link`, {
    headers: admin,
  })
  expect(link.ok()).toBeTruthy()
  const { url } = (await link.json()) as { url: string }
  const ok = await request.get(`${TICKET}${url}`)
  expect(ok.status()).toBe(200)
  const h = ok.headers()
  expect(h['content-type']).toBe('application/gzip')
  expect(h['content-disposition']).toMatch(/^attachment; filename="sub2api-ticket-backup-/)
  expect(h['cache-control']).toBe('no-store')
  expect(h['x-content-type-options']).toBe('nosniff')
  expect(Number(h['content-length'])).toBe(done?.sizeBytes)
  expect((await ok.body()).length).toBe(done?.sizeBytes)

  // No signature, and an admin bearer token does not stand in for one.
  for (const headers of [{}, admin]) {
    const res = await request.get(`${TICKET}/api/backup-download/${id}`, { headers })
    expect(res.status()).toBe(403)
  }
  const agent = await authFor(request, 'agent-token')
  const res = await request.get(`${TICKET}/api/admin/backups`, { headers: agent })
  expect(res.status()).toBe(403)
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FORBIDDEN')
})

test(`after two more backups only ${KEEP} finished ones are kept`, async ({ page, request }) => {
  test.setTimeout(4 * BACKUP_DONE_MS)
  for (let i = 0; i < 2; i++) {
    await settled(request)
    const res = await request.post(`${TICKET}/api/admin/backups`, { headers: admin, data: {} })
    expect(res.status()).toBe(202)
    const id = ((await res.json()) as Backup).id
    await expect
      .poll(async () => (await listBackups(request)).find((b) => b.id === id)?.status, {
        timeout: BACKUP_DONE_MS,
        intervals: [500],
      })
      .toBe('done')
  }
  // The older ones are marked for deletion when the last one finishes, then removed by the cron.
  const items = await settled(request)
  expect(items.filter((b) => b.status === 'done')).toHaveLength(KEEP)

  const frame = await openBackups(page)
  await expect(frame.locator('[data-test="backup-row"]', { hasText: '已完成' })).toHaveCount(KEEP)
})
