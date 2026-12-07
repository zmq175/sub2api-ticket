import { readFile } from 'node:fs/promises'
import { type APIRequestContext, type Browser, expect, type Page, test } from '@playwright/test'
import { type Auth, authFor, ensureTeamMember, TICKET } from './setup'

// P4 workspace flow: branding, round robin, tags and bulk, presence, canned replies and SLA pause,
// rating and stats, audit log. Steps share state and run in order.
const MOCK = 'http://localhost:4100'
/** Unique per attempt: a retry runs against the first attempt's data. */
const RUN = Date.now().toString(36)
const SITE_NAME = `E2E 工作台 ${RUN}`
const COLOR = '#c2410c'
const COLOR_RGB = 'rgb(194, 65, 12)'
const TIMEZONE = 'Asia/Shanghai'
const SUBJECT_A = `工作台 A ${RUN}`
const SUBJECT_B = `工作台 B ${RUN}`
const TAG = `vip-${RUN}`
const CANNED_TITLE = 'E2E 正在处理'
const CANNED_BODY = '{{user.name}} 你好，工单 {{ticket.number}} 我们正在处理。'
const USER_REPLY = '补充：订单号 778899'

type General = {
  siteName: string
  primaryColor: string
  defaultLocale: 'zh' | 'en'
  timezone: string
  openInSiteUrl: string
}
type Automation = { autoResolveDays: number; autoCloseDays: number; autoAssign: string }
type Stats = { daily: { created: number }[]; satisfaction: { count: number } }

let admin: Auth
let original: { general: General; automation: Automation }
let baseline: { created: number; ratings: number }
const tickets: { a: { number: number; label: string }; b: { number: number; label: string } } = {
  a: { number: 0, label: '' },
  b: { number: 0, label: '' },
}

function embedded(page: Page, as: string) {
  return page.goto(`${MOCK}/custom/1?as=${as}`).then(() => ({
    frame: page.frameLocator('#ticket'),
    ticketFrame: () => {
      const f = page.frames().find((x) => x.url().startsWith(TICKET))
      if (!f) throw new Error('ticket frame not found')
      return f
    },
  }))
}

/** A fresh browser context (own session storage and HTTP cache) embedded as `as`. */
async function asSomeoneElse(browser: Browser, as: string) {
  const ctx = await browser.newContext({ locale: 'zh-CN' })
  const page = await ctx.newPage()
  return { ctx, page, ...(await embedded(page, as)) }
}

async function getJson<T>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(`${TICKET}${path}`, { headers: admin })
  expect(res.ok(), path).toBeTruthy()
  return (await res.json()) as T
}

const sumCreated = (s: Stats) => s.daily.reduce((n, d) => n + d.created, 0)

async function openStaffTicket(page: Page, as: string, number: number) {
  const view = await embedded(page, as)
  await expect(view.frame.getByRole('link', { name: '工单队列' })).toBeVisible()
  await view.ticketFrame().goto(`${TICKET}/agent/t/${number}`)
  return view
}

test.describe.configure({ mode: 'serial' })
test.use({ locale: 'zh-CN' })

test.beforeAll(async ({ request }) => {
  admin = await authFor(request, 'admin-token')
  // Agents A (bob, also added by flow.spec.ts) and B (dave). Logging in binds the member, which
  // round robin needs.
  await ensureTeamMember(request, admin, { email: 'agent@e2e.test', role: 'agent' })
  await ensureTeamMember(request, admin, { email: 'agent2@e2e.test', role: 'agent' })
  await authFor(request, 'agent2-token')

  // Personal canned reply of agent A; created once per database.
  const bob = await authFor(request, 'agent-token')
  const canned = await request.get(`${TICKET}/api/agent/canned`, { headers: bob })
  expect(canned.ok()).toBeTruthy()
  const items = ((await canned.json()) as { items: { title: string }[] }).items
  if (!items.some((c) => c.title === CANNED_TITLE)) {
    const res = await request.post(`${TICKET}/api/agent/canned`, {
      headers: bob,
      data: { title: CANNED_TITLE, body: CANNED_BODY, shared: false },
    })
    expect(res.status()).toBe(201)
  }

  const general = await getJson<General & Record<string, unknown>>(
    request,
    '/api/admin/settings/general',
  )
  original = {
    general: {
      siteName: general.siteName,
      primaryColor: general.primaryColor,
      defaultLocale: general.defaultLocale,
      timezone: general.timezone,
      openInSiteUrl: general.openInSiteUrl,
    },
    automation: await getJson<Automation>(request, '/api/admin/settings/automation'),
  }
  const stats = await getJson<Stats>(request, '/api/stats?days=30')
  baseline = { created: sumCreated(stats), ratings: stats.satisfaction.count }
})

// Later specs (email.spec.ts) share the server: put branding and auto-assign back.
test.afterAll(async ({ request }) => {
  if (!original) return
  const g = await request.put(`${TICKET}/api/admin/settings/general`, {
    headers: admin,
    data: original.general,
  })
  expect(g.ok()).toBeTruthy()
  const a = await request.put(`${TICKET}/api/admin/settings/automation`, {
    headers: admin,
    data: original.automation,
  })
  expect(a.ok()).toBeTruthy()
})

test('1. admin brands the site; the user page follows', async ({ page, browser }) => {
  const { frame } = await embedded(page, 'admin-token')
  await frame.getByRole('link', { name: '设置', exact: true }).click()
  await frame.getByRole('link', { name: '常规', exact: true }).click()
  await expect(frame.locator('#gen-site-name')).not.toHaveValue('')
  await frame.locator('#gen-site-name').fill(SITE_NAME)
  await frame.locator('#gen-color').fill(COLOR)
  await frame.locator('#gen-timezone').fill(TIMEZONE)
  await frame.locator('[data-test="save-general"]').click()
  await expect(frame.locator('[data-test="saved"]')).toBeVisible()

  // Saved values survive a reload of the settings page.
  await page.reload()
  await frame.getByRole('link', { name: '设置', exact: true }).click()
  await frame.getByRole('link', { name: '常规', exact: true }).click()
  await expect(frame.locator('#gen-site-name')).toHaveValue(SITE_NAME)
  await expect(frame.locator('#gen-color')).toHaveValue(COLOR)
  await expect(frame.locator('#gen-timezone')).toHaveValue(TIMEZONE)

  const user = await asSomeoneElse(browser, 'user2-token')
  const newTicket = user.frame.getByRole('link', { name: '新建工单' })
  await expect(newTicket).toBeVisible()
  await expect.poll(() => user.ticketFrame().title()).toBe(SITE_NAME)
  await expect(newTicket).toHaveCSS('background-color', COLOR_RGB)
  await user.ctx.close()
})

test('2. round robin gives two new tickets to two agents', async ({ page, browser }) => {
  const { frame } = await embedded(page, 'admin-token')
  await frame.getByRole('link', { name: '设置', exact: true }).click()
  await frame.getByRole('link', { name: 'SLA 与自动化' }).click()
  await frame.locator('#auto-assign').selectOption('round_robin')
  await frame.locator('[data-test="save-automation"]').click()
  await expect(frame.locator('#automation-form [data-test="saved"]')).toBeVisible()

  const user = await asSomeoneElse(browser, 'user2-token')
  for (const [key, subject] of [
    ['a', SUBJECT_A],
    ['b', SUBJECT_B],
  ] as const) {
    await user.frame.getByRole('link', { name: '新建工单' }).click()
    await user.frame.locator('[data-test="subject"]').fill(subject)
    await user.frame.locator('textarea').first().fill(`${subject}：无法登录`)
    await user.frame.getByRole('button', { name: '提交工单' }).click()
    const heading = user.frame.getByRole('heading', { name: subject })
    await expect(heading).toBeVisible()
    const label = /#\d+/.exec((await heading.textContent()) ?? '')?.[0] ?? ''
    expect(label).not.toBe('')
    tickets[key] = { number: Number(label.slice(1)), label }
    await user.frame.getByRole('link', { name: '返回', exact: true }).click()
  }
  await user.ctx.close()

  // The queue shows one ticket for each agent.
  const agent = await asSomeoneElse(browser, 'agent-token')
  await agent.frame.getByRole('link', { name: '工单队列' }).click()
  await agent.frame.locator('[data-test="view-all"]').click()
  const assignees: string[] = []
  for (const subject of [SUBJECT_A, SUBJECT_B]) {
    const row = agent.frame.locator('tbody tr', { hasText: subject })
    await expect(row).toHaveCount(1)
    // Columns: select, #, subject, requester, category, priority, status, SLA, assignee, updated.
    assignees.push(((await row.locator('td').nth(8).textContent()) ?? '').trim())
  }
  expect(assignees.sort()).toEqual(['bob', 'dave'])
  await agent.ctx.close()
})

test('3. agent A tags and moves both tickets in bulk, then filters by tag', async ({ page }) => {
  const { frame } = await embedded(page, 'agent-token')
  await frame.getByRole('link', { name: '工单队列' }).click()
  await frame.locator('[data-test="view-all"]').click()
  const rowA = frame.locator('tbody tr', { hasText: SUBJECT_A })
  const rowB = frame.locator('tbody tr', { hasText: SUBJECT_B })
  const bulk = async (kind: 'addTag' | 'status', fill: () => Promise<unknown>) => {
    await rowA.locator('[data-test="select-row"]').check()
    await rowB.locator('[data-test="select-row"]').check()
    await expect(frame.locator('[data-test="bulk-bar"]')).toContainText('已选 2 张')
    await frame.locator('[data-test="bulk-kind"]').selectOption(kind)
    await fill()
    const done = page.waitForResponse(
      (r) => r.url().endsWith('/api/agent/tickets/bulk') && r.request().method() === 'POST',
    )
    await frame.locator('[data-test="bulk-apply"]').click()
    expect((await done).status()).toBe(200)
    await expect(frame.getByRole('status').filter({ hasText: '已更新 2 张工单' })).toBeVisible()
    await expect(frame.locator('[data-test="bulk-bar"]')).toHaveCount(0)
  }

  await bulk('addTag', () => frame.locator('[data-test="bulk-tag"]').fill(TAG))
  for (const row of [rowA, rowB]) {
    await expect(row.locator('[data-test="row-tag"]', { hasText: TAG })).toBeVisible()
  }
  await bulk('status', () => frame.locator('[data-test="bulk-status"]').selectOption('in_progress'))
  for (const row of [rowA, rowB]) await expect(row).toContainText('处理中')

  await frame.locator('[data-test="filter-tag"]').selectOption({ label: TAG })
  const rows = frame.locator('tbody tr')
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: SUBJECT_A })).toHaveCount(1)
  await expect(rows.filter({ hasText: SUBJECT_B })).toHaveCount(1)
  await expect(rows.filter({ hasText: TAG })).toHaveCount(2)
})

test('4. agent B sees that agent A is viewing the ticket', async ({ page, browser }) => {
  const reported = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/agent/tickets/${tickets.a.number}/presence`) &&
      r.request().method() === 'POST',
  )
  const a = await openStaffTicket(page, 'agent-token', tickets.a.number)
  await expect(a.frame.getByRole('heading', { name: SUBJECT_A })).toBeVisible()
  expect((await reported).ok()).toBeTruthy()
  // Nobody else is on the ticket yet (A never sees itself).
  await expect(a.frame.locator('[data-test="presence"]')).toHaveCount(0)

  const ctx = await browser.newContext({ locale: 'zh-CN' })
  const b = await openStaffTicket(await ctx.newPage(), 'agent2-token', tickets.a.number)
  await expect(b.frame.getByRole('heading', { name: SUBJECT_A })).toBeVisible()
  await expect(b.frame.locator('[data-test="presence"]')).toContainText('bob 正在查看')
  await ctx.close()
})

test('5. canned reply + waiting pauses the SLA; the user reply resumes it', async ({
  page,
  browser,
}) => {
  const { frame, ticketFrame } = await openStaffTicket(page, 'agent-token', tickets.a.number)
  await expect(frame.getByRole('heading', { name: SUBJECT_A })).toBeVisible()
  const sla = frame.locator('aside [data-test="sla-countdown"]')
  await expect(sla).toHaveAttribute('data-state', 'ok')

  await frame.locator('[data-test="canned-open"]').click()
  await frame.locator('[data-test="canned-item"]', { hasText: CANNED_TITLE }).click()
  const filled = `carol 你好，工单 ${tickets.a.label} 我们正在处理。`
  await expect(frame.locator('textarea')).toHaveValue(filled)
  await frame
    .locator('label', { hasText: '回复并设为' })
    .locator('select')
    .selectOption({ label: '等待用户' })
  await frame.getByRole('button', { name: '发送' }).click()
  await expect(frame.getByText(filled)).toBeVisible()
  await expect(frame.locator('header').getByText('等待用户')).toBeVisible()
  await expect(sla).toHaveAttribute('data-state', 'paused')
  await expect(sla.locator('[data-test="sla-paused"]')).toBeVisible()

  const user = await asSomeoneElse(browser, 'user2-token')
  await user.frame.getByRole('link', { name: SUBJECT_A }).click()
  await expect(user.frame.getByText(filled)).toBeVisible()
  await user.frame.locator('textarea').fill(USER_REPLY)
  await user.frame.getByRole('button', { name: '发送' }).click()
  await expect(user.frame.getByText(USER_REPLY)).toBeVisible()
  await expect(user.frame.locator('header').getByText('处理中')).toBeVisible()
  await user.ctx.close()

  // The agent's view after the reply: in progress, the resolution clock runs again.
  await ticketFrame().goto(`${TICKET}/agent/t/${tickets.a.number}`)
  await expect(frame.getByText(USER_REPLY)).toBeVisible()
  await expect(frame.locator('header').getByText('处理中')).toBeVisible()
  await expect(sla).toHaveAttribute('data-state', 'ok')
  await expect(sla.locator('[data-test="sla-paused"]')).toHaveCount(0)
  await expect(sla).toContainText(/解决\s*剩余/)
})

test('6. the user rates; the admin sees it in stats and exports CSV', async ({ page, browser }) => {
  const agent = await openStaffTicket(page, 'agent-token', tickets.a.number)
  await agent.frame.getByRole('button', { name: '公开回复' }).click()
  await agent.frame.locator('textarea').fill('已为你重置登录状态。')
  await agent.frame
    .locator('label', { hasText: '回复并设为' })
    .locator('select')
    .selectOption({ label: '已解决' })
  await agent.frame.getByRole('button', { name: '发送' }).click()
  await expect(agent.frame.locator('header').getByText('已解决')).toBeVisible()

  const user = await asSomeoneElse(browser, 'user2-token')
  await user.frame.getByRole('link', { name: SUBJECT_A }).click()
  await user.frame.locator('[data-test="star-5"]').click()
  await user.frame.locator('[data-test="rate-comment"]').fill('很快解决了')
  await user.frame.locator('[data-test="rate-submit"]').click()
  const rated = user.frame.locator('[data-test="rated"]')
  await expect(rated).toHaveAttribute('aria-label', '评分：5 / 5')
  await expect(rated).toContainText('很快解决了')
  await user.ctx.close()

  const { frame } = await embedded(page, 'admin-token')
  await frame.getByRole('link', { name: '统计', exact: true }).click()
  await expect(frame.locator('[data-test="satisfaction-avg"]')).toContainText(
    `${baseline.ratings + 1} 条评分`,
  )
  // The screen-reader table lists the daily counts behind the chart.
  const created = frame.locator('table.sr-only tbody tr td:nth-child(2)')
  await expect
    .poll(async () => (await created.allInnerTexts()).reduce((n, t) => n + Number(t), 0))
    .toBe(baseline.created + 2)

  const download = page.waitForEvent('download')
  await frame.locator('[data-test="export-daily"]').click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/\.csv$/)
  const bytes = await readFile(await file.path())
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  expect(bytes.toString('utf8')).toContain('\r\n')
})

test('7. the audit log filters to the settings changes', async ({ page }) => {
  const { frame } = await embedded(page, 'admin-token')
  await frame.getByRole('link', { name: '设置', exact: true }).click()
  await frame.getByRole('link', { name: '审计日志' }).click()
  await frame.locator('#audit-action').fill('settings.update')
  await frame.locator('#audit-target-type').fill('settings')
  const filtered = page.waitForResponse((r) =>
    r.url().includes('/api/admin/audit?action=settings.update'),
  )
  await frame.locator('[data-test="audit-apply"]').click()
  expect((await filtered).ok()).toBeTruthy()

  const rows = frame.locator('[data-test="audit-row"]')
  for (const key of ['general', 'automation']) {
    const row = rows.filter({ hasText: `"key":"${key}"` }).first()
    await expect(row).toBeVisible()
    await expect(row).toContainText('root')
  }
  await expect(rows.filter({ hasNotText: 'settings.update' })).toHaveCount(0)
})
