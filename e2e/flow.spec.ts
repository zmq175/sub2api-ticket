import { expect, type FrameLocator, type Page, test } from '@playwright/test'

const MOCK = 'http://localhost:4100'
const TICKET = 'http://localhost:4101'
const SUBJECT = 'Cannot pay 💳 订单失败 😀'
const BODY = 'Payment failed.\n\n<script>alert(1)</script>\n\nrequest id: abc'
const PUBLIC_REPLY = 'We are looking into it (public)'
const INTERNAL_NOTE = 'secret internal note: check ledger'
const USER_FOLLOWUP = 'Here are the details you asked for'

async function sessionFor(request: import('@playwright/test').APIRequestContext, token: string) {
  const res = await request.post(`${TICKET}/api/auth/exchange`, { data: { token } })
  expect(res.ok()).toBeTruthy()
  return (await res.json()) as { session: string }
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

async function openTicketAsUser(frame: FrameLocator) {
  await frame.getByRole('link', { name: SUBJECT }).click()
}

test.describe.configure({ mode: 'serial' })
test.use({ locale: 'zh-CN' })

test.beforeAll(async ({ request }) => {
  const admin = await sessionFor(request, 'admin-token')
  const auth = { Authorization: `Bearer ${admin.session}` }
  const cat = await request.post(`${TICKET}/api/admin/categories`, {
    headers: auth,
    data: { nameZh: '账单问题', nameEn: 'Billing', sort: 1 },
  })
  expect(cat.status()).toBe(201)
  // Added with different email casing than sub2api reports; must bind on first login.
  const member = await request.post(`${TICKET}/api/admin/team`, {
    headers: auth,
    data: { email: 'AGENT@e2e.test', role: 'agent' },
  })
  expect(member.status()).toBe(201)
})

test('embedded user creates ticket and token is scrubbed', async ({ page }) => {
  const dialogs: string[] = []
  page.on('dialog', async (d) => {
    dialogs.push(d.message())
    await d.dismiss()
  })
  const { frame, ticketFrame } = await embedded(page, 'user-token')

  await expect(frame.getByRole('link', { name: '新建工单' })).toBeVisible()
  const url = await ticketFrame().evaluate(() => location.href)
  expect(url).not.toContain('token=')
  expect(url).not.toContain('user_id=')
  expect(url).toContain('ui_mode=embedded')

  await frame.getByRole('link', { name: '新建工单' }).click()
  await frame.locator('select').first().selectOption({ label: '账单问题' })
  await frame.locator('input[maxlength="200"]').fill(SUBJECT)
  await frame.locator('textarea').first().fill(BODY)
  await frame.getByRole('button', { name: '提交工单' }).click()

  await expect(frame.getByRole('heading', { name: /#000001/ })).toContainText(SUBJECT)
  await expect(frame.locator('main script')).toHaveCount(0)
  await expect(frame.getByText('request id: abc')).toBeVisible()
  expect(dialogs).toEqual([])
  expect(await ticketFrame().evaluate(() => location.href)).not.toContain('token=')
  const stored = await ticketFrame().evaluate(() => sessionStorage.getItem('st_session') ?? '')
  expect(stored).not.toContain('user-token')
})

test('agent handles ticket; internal note invisible to user', async ({ page, browser }) => {
  const { frame } = await embedded(page, 'agent-token')
  await frame.getByRole('link', { name: '客服工作台' }).click()
  // "未分配" view is the default.
  await frame.getByRole('link', { name: SUBJECT }).click()

  await frame.locator('aside select').nth(3).selectOption({ label: 'bob' })
  await page.waitForTimeout(1500)
  await expect(frame.getByText('处理人已变更为「bob」')).toBeVisible()

  await frame.getByRole('button', { name: '内部备注' }).click()
  await frame.locator('textarea').fill(INTERNAL_NOTE)
  await frame.getByRole('button', { name: '发送' }).click()
  await expect(frame.getByText(INTERNAL_NOTE)).toBeVisible()

  await frame.getByRole('button', { name: '公开回复' }).click()
  await frame.locator('textarea').fill(PUBLIC_REPLY)
  await frame.locator('label', { hasText: '回复并设为' }).locator('select').selectOption({
    label: '等待用户',
  })
  await frame.getByRole('button', { name: '发送' }).click()
  await expect(frame.getByText(PUBLIC_REPLY)).toBeVisible()
  await expect(frame.locator('header').getByText('等待用户')).toBeVisible()
  // Event rows show names, never raw objects or ids.
  await expect(frame.getByText('[object Object]')).toHaveCount(0)

  // Back to the user's view in a separate browser context.
  const ctx = await browser.newContext()
  const userPage = await ctx.newPage()
  const { frame: uf } = await embedded(userPage, 'user-token')
  await openTicketAsUser(uf)
  await expect(uf.getByText(PUBLIC_REPLY)).toBeVisible()
  await expect(uf.getByText(INTERNAL_NOTE)).toHaveCount(0)
  await expect(uf.locator('header').getByText('等待用户')).toBeVisible()

  await uf.locator('textarea').fill(USER_FOLLOWUP)
  await uf.getByRole('button', { name: '发送' }).click()
  await expect(uf.getByText(USER_FOLLOWUP)).toBeVisible()
  await expect(uf.locator('header').getByText('处理中')).toBeVisible()
  await expect(uf.getByText(INTERNAL_NOTE)).toHaveCount(0)
  await ctx.close()
})

test('expired session shows refresh hint', async ({ page }) => {
  const { frame, ticketFrame } = await embedded(page, 'user-token')
  await expect(frame.getByRole('link', { name: '新建工单' })).toBeVisible()
  await ticketFrame().evaluate(() => sessionStorage.clear())
  await ticketFrame().goto(`${TICKET}/t/1`)
  await expect(frame.getByText('请刷新')).toBeVisible()
})
