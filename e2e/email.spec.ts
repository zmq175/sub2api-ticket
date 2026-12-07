import { type APIRequestContext, expect, type Page, test } from '@playwright/test'

// Email notification flow against the in-process SMTP sink (smtp-sink.ts). Runs as its own
// Playwright project after the other specs (see playwright.config.ts): it turns email on.
const MOCK = 'http://localhost:4100'
const TICKET = 'http://localhost:4101'
const SINK = 'http://127.0.0.1:2580'
const ADMIN = 'admin@e2e.test'
const REQUESTER = 'user@e2e.test'
const OPEN_IN_SITE = `${MOCK}/custom/1`
const SUBJECT = 'Email flow 邮件通知 ✉️'
const BODY = 'My invoice is missing.'
const INFO_REQUEST = 'Which invoice number?'
const LINK_REPLY = 'It is INV-42 (sent from the email link)'
const RESOLVED_REPLY = 'Re-issued INV-42.'
const MAIL_TIMEOUT = 15_000

interface SinkMessage {
  envelope: { from: string | null; to: string[] }
  subject: string
  headers: Record<string, string>
  text: string
  html: string
}

async function inbox(request: APIRequestContext, to: string): Promise<SinkMessage[]> {
  const res = await request.get(`${SINK}/messages?to=${encodeURIComponent(to)}`)
  expect(res.ok()).toBeTruthy()
  return (await res.json()) as SinkMessage[]
}

/** Polls the sink until a mail to `to` matches; no fixed sleeps. */
async function waitForMail(
  request: APIRequestContext,
  to: string,
  match: (m: SinkMessage) => boolean,
  what: string,
): Promise<SinkMessage> {
  let hit: SinkMessage | undefined
  await expect
    .poll(
      async () => {
        hit = (await inbox(request, to)).find(match)
        return hit !== undefined
      },
      { message: `mail to ${to}: ${what}`, timeout: MAIL_TIMEOUT },
    )
    .toBe(true)
  return hit as SinkMessage
}

async function sessionFor(request: APIRequestContext, token: string): Promise<string> {
  const res = await request.post(`${TICKET}/api/auth/exchange`, { data: { token } })
  expect(res.ok()).toBeTruthy()
  return ((await res.json()) as { session: string }).session
}

function embedded(page: Page, as: string) {
  return page.goto(`${MOCK}/custom/1?as=${as}`).then(() => page.frameLocator('#ticket'))
}

/** The ticket link in a mail's text part (taken from the real mail, never constructed). */
function linkIn(mail: SinkMessage, path: string): string {
  const re = new RegExp(`${TICKET.replace(/[.]/g, '\\.')}${path}\\?k=[A-Za-z0-9._~-]+`)
  const m = re.exec(mail.text)
  expect(m, `link ${path}?k=… in:\n${mail.text}`).not.toBeNull()
  return (m as RegExpExecArray)[0]
}

let adminAuth: { Authorization: string }
let ticketNumber = 0
let ticketId = ''
let requesterLink = ''

test.describe.configure({ mode: 'serial' })
test.use({ locale: 'zh-CN' })

test.beforeAll(async ({ request }) => {
  adminAuth = { Authorization: `Bearer ${await sessionFor(request, 'admin-token')}` }
  expect((await request.delete(`${SINK}/messages`)).ok()).toBeTruthy()
})

test('1. admin configures SMTP and sends a test mail', async ({ page, request }) => {
  const frame = await embedded(page, 'admin-token')
  await frame.getByRole('link', { name: '设置', exact: true }).click()
  await frame.getByRole('link', { name: '邮件设置', exact: true }).click()
  await expect(frame.getByRole('heading', { name: '邮件设置' })).toBeVisible()

  await frame.locator('#email-enabled').check()
  await frame.locator('#provider-smtp').check()
  await frame.locator('#smtp-host').fill('127.0.0.1')
  await frame.locator('#smtp-port').fill('2525')
  await frame.locator('#smtp-secure').selectOption('none')
  // The sink accepts any AUTH: this also exercises the sealed password round trip.
  await frame.locator('#smtp-username').fill('sink')
  await frame.locator('#smtp-password').fill('sink-password')
  await frame.locator('#from-name').fill('工单中心')
  await frame.locator('#from-address').fill('tickets@e2e.test')
  await frame.locator('[data-test="save-email"]').click()
  await expect(frame.getByText('设置已保存')).toBeVisible()

  await frame.locator('#coalesce-seconds').fill('0')
  await frame.locator('[data-test="save-notif"]').click()
  await expect(frame.getByText('通知设置已保存')).toBeVisible()

  await expect(frame.locator('#test-to')).toHaveValue(ADMIN)
  await frame.locator('[data-test="send-test"]').click()
  await expect(frame.locator('[data-test="test-result"]')).toHaveText('测试邮件已发送')
  const mail = await waitForMail(request, ADMIN, (m) => m.subject.includes('测试邮件'), 'test')
  expect(mail.envelope.from).toBe('tickets@e2e.test')
  expect(mail.headers.from).toContain('<tickets@e2e.test>')
  expect(mail.text).toContain('工单中心')
  expect(`${mail.text}${mail.html}`).not.toContain('example.com')

  // P4: the "open in site" address moved from the email settings to General settings.
  await frame.getByRole('link', { name: '常规', exact: true }).click()
  await frame.locator('#gen-open-url').fill(OPEN_IN_SITE)
  await frame.locator('[data-test="save-general"]').click()
  await expect(frame.locator('[data-test="saved"]')).toBeVisible()
})

test('2. new ticket mails the admin a staff link', async ({ page, request, browser }) => {
  const frame = await embedded(page, 'user-token')
  await frame.getByRole('link', { name: '新建工单' }).click()
  await frame.locator('[data-test="subject"]').fill(SUBJECT)
  await frame.locator('textarea').first().fill(BODY)
  await frame.getByRole('button', { name: '提交工单' }).click()
  const heading = frame.getByRole('heading', { name: SUBJECT })
  await expect(heading).toBeVisible()
  ticketNumber = Number(/#(\d+)/.exec((await heading.textContent()) ?? '')?.[1])
  expect(ticketNumber).toBeGreaterThan(0)
  const res = await request.get(`${TICKET}/api/agent/tickets/${ticketNumber}`, {
    headers: adminAuth,
  })
  expect(res.ok()).toBeTruthy()
  ticketId = ((await res.json()) as { ticket: { id: string } }).ticket.id

  const mail = await waitForMail(
    request,
    ADMIN,
    (m) => m.subject.includes('新工单') && m.subject.includes(SUBJECT),
    'ticket_created',
  )
  const staffLink = linkIn(mail, `/agent/t/${ticketNumber}`)
  expect(mail.text).toContain(BODY)

  // The staff link opens the agent view of this ticket, without the staff-only panel.
  const ctx = await browser.newContext({ locale: 'zh-CN' })
  const agentPage = await ctx.newPage()
  await agentPage.goto(staffLink)
  await expect(agentPage.getByRole('heading', { name: SUBJECT })).toBeVisible()
  await expect(agentPage).toHaveURL(`${TICKET}/agent/t/${ticketNumber}`)
  await expect(agentPage.locator('[data-test="link-banner"]')).toBeVisible()
  await expect(agentPage.getByRole('button', { name: '内部备注' })).toHaveCount(0)
  await ctx.close()
})

test('3. info request mails the requester, threaded and unsubscribable', async ({
  page,
  request,
  browser,
}) => {
  const frame = await embedded(page, 'admin-token')
  await frame.getByRole('link', { name: '工单队列' }).click()
  await frame.getByRole('link', { name: SUBJECT }).click()
  await frame.getByRole('button', { name: '公开回复' }).click()
  await frame.locator('textarea').fill(INFO_REQUEST)
  await frame
    .locator('label', { hasText: '回复并设为' })
    .locator('select')
    .selectOption({ label: '等待用户' })
  await frame.getByRole('button', { name: '发送' }).click()
  await expect(frame.getByText(INFO_REQUEST)).toBeVisible()

  const mail = await waitForMail(
    request,
    REQUESTER,
    (m) => m.subject.includes('需要你补充信息') && m.subject.includes(SUBJECT),
    'info_requested',
  )
  expect(mail.headers.references).toBe(`<ticket-${ticketId}@localhost>`)
  expect(mail.headers['in-reply-to']).toBe(`<ticket-${ticketId}@localhost>`)
  expect(mail.headers['list-unsubscribe']).toMatch(
    new RegExp(`^<${TICKET}/unsubscribe\\?t=[^>\\s]+>$`),
  )
  expect(mail.headers['list-unsubscribe-post']).toBe('List-Unsubscribe=One-Click')
  expect(mail.headers['message-id']).toMatch(/^<[0-9a-f-]{36}@localhost>$/)
  expect(mail.text).toContain(INFO_REQUEST)
  expect(mail.html).toContain(INFO_REQUEST)
  requesterLink = linkIn(mail, `/t/${ticketNumber}`)

  // Unsubscribe from replies: RFC 8058 one-click POST, then the page behind the same URL.
  const unsubscribeUrl = (mail.headers['list-unsubscribe'] as string).slice(1, -1)
  const oneClick = await request.post(unsubscribeUrl, {
    form: { 'List-Unsubscribe': 'One-Click' },
  })
  expect(oneClick.status()).toBe(200)
  const ctx = await browser.newContext({ locale: 'zh-CN' })
  const unsub = await ctx.newPage()
  await unsub.goto(unsubscribeUrl)
  await unsub.locator('[data-test="confirm-unsubscribe"]').click()
  await expect(unsub.locator('[data-test="unsubscribed"]')).toHaveText('已退订')
  await expect(unsub.getByText('你将不再收到“工单有新回复”的邮件通知。')).toBeVisible()
  await ctx.close()
})

test('4. the requester link opens a scoped session on that ticket only', async ({ browser }) => {
  const ctx = await browser.newContext({ locale: 'zh-CN' })
  const page = await ctx.newPage()
  await page.goto(requesterLink)
  await expect(page.getByRole('heading', { name: SUBJECT })).toBeVisible()
  await expect(page).toHaveURL(`${TICKET}/t/${ticketNumber}`)
  expect(page.url()).not.toContain('k=')
  await expect(page.locator('[data-test="link-banner"]')).toBeVisible()
  // Closing is not on the link whitelist (R9): the action is not offered.
  await expect(page.getByRole('button', { name: '关闭工单' })).toHaveCount(0)

  await page.locator('textarea').fill(LINK_REPLY)
  await page.getByRole('button', { name: '发送' }).click()
  await expect(page.getByText(LINK_REPLY)).toBeVisible()

  await page.goto(`${TICKET}/`)
  await expect(page).toHaveURL(`${TICKET}/t/${ticketNumber}`)
  await expect(page.getByRole('heading', { name: SUBJECT })).toBeVisible()

  const session = await page.evaluate(
    () =>
      (JSON.parse(sessionStorage.getItem('st_session') ?? 'null') as { session: string }).session,
  )
  const auth = { Authorization: `Bearer ${session}` }
  const list = await page.request.get(`${TICKET}/api/tickets`, { headers: auth })
  expect(list.status()).toBe(403)
  expect(((await list.json()) as { error: { code: string } }).error.code).toBe('SCOPE_RESTRICTED')
  const own = await page.request.get(`${TICKET}/api/tickets/${ticketNumber}`, { headers: auth })
  expect(own.status()).toBe(200)
  await ctx.close()
})

// The requester unsubscribed from replies in step 3: the resolved mail is sent regardless.
test('5. resolving mails the requester without List-Unsubscribe', async ({ page, request }) => {
  const frame = await embedded(page, 'admin-token')
  await frame.getByRole('link', { name: '工单队列' }).click()
  await frame.getByRole('button', { name: /^全部/ }).click()
  await frame.getByRole('link', { name: SUBJECT }).click()
  await expect(frame.getByText(LINK_REPLY)).toBeVisible()
  await frame.getByRole('button', { name: '公开回复' }).click()
  await frame.locator('textarea').fill(RESOLVED_REPLY)
  await frame
    .locator('label', { hasText: '回复并设为' })
    .locator('select')
    .selectOption({ label: '已解决' })
  await frame.getByRole('button', { name: '发送' }).click()
  await expect(frame.locator('header').getByText('已解决')).toBeVisible()

  const mail = await waitForMail(
    request,
    REQUESTER,
    (m) => m.subject.includes('已解决') && m.subject.includes(SUBJECT),
    'ticket_resolved',
  )
  // the resolving reply is quoted (it came with the status change)
  expect(mail.text).toContain(RESOLVED_REPLY)
  expect(mail.headers.references).toBe(`<ticket-${ticketId}@localhost>`)
  expect(mail.headers['list-unsubscribe']).toBeUndefined()
  expect(mail.headers['list-unsubscribe-post']).toBeUndefined()
})

test('6. the outbox lists every notification as sent', async ({ page, request }) => {
  // The admin hears about the user's reply from step 4 as well.
  await waitForMail(
    request,
    ADMIN,
    (m) => m.subject.includes('有新回复') && m.subject.includes(SUBJECT),
    'user_replied',
  )
  type Outbox = { items: { status: string; subject: string; toEmail: string }[]; total: number }
  // The mail reached the sink just before the row is marked sent: wait for every row to settle.
  await expect
    .poll(
      async () => {
        const res = await request.get(`${TICKET}/api/admin/email/outbox?pageSize=50`, {
          headers: adminAuth,
        })
        const rows = ((await res.json()) as Outbox).items.filter((i) => i.subject.includes(SUBJECT))
        return rows.length >= 4 && rows.every((i) => i.status === 'sent')
      },
      { message: 'outbox rows for the ticket all sent', timeout: MAIL_TIMEOUT },
    )
    .toBe(true)

  const frame = await embedded(page, 'admin-token')
  await frame.getByRole('link', { name: '设置', exact: true }).click()
  await frame.getByRole('link', { name: '投递记录' }).click()
  await expect(frame.getByRole('heading', { name: '投递记录' })).toBeVisible()
  const rows = frame.locator('tbody tr', { hasText: SUBJECT })
  const expected: [string, string][] = [
    [ADMIN, '新工单'],
    [REQUESTER, '需要你补充信息'],
    [ADMIN, '有新回复'],
    [REQUESTER, '已解决'],
  ]
  for (const [to, kind] of expected) {
    const row = rows.filter({ hasText: to }).filter({ hasText: kind })
    await expect(row).toHaveCount(1)
    await expect(row).toContainText('已发送')
  }
  await expect(rows.filter({ hasText: /待发送|发送中|失败/ })).toHaveCount(0)
})

test('7. with links disabled the old link shows the open-in-site page', async ({
  page,
  browser,
}) => {
  const frame = await embedded(page, 'admin-token')
  await frame.getByRole('link', { name: '设置', exact: true }).click()
  await frame.getByRole('link', { name: '邮件设置', exact: true }).click()
  await expect(frame.locator('#links-enabled')).toBeChecked()
  await frame.locator('#links-enabled').uncheck()
  await frame.locator('[data-test="save-notif"]').click()
  await expect(frame.getByText('通知设置已保存')).toBeVisible()

  const ctx = await browser.newContext({ locale: 'zh-CN' })
  const linkPage = await ctx.newPage()
  await linkPage.goto(requesterLink)
  await expect(linkPage.getByRole('heading', { name: '无法通过邮件链接打开' })).toBeVisible()
  await expect(linkPage.getByText('邮件深链接已关闭')).toBeVisible()
  const open = linkPage.locator('[data-test="open-in-site"]')
  await expect(open).toBeVisible()
  await expect(open).toHaveAttribute('href', OPEN_IN_SITE)
  expect(linkPage.url()).not.toContain('k=')
  await ctx.close()
})
