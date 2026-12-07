import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { type APIRequestContext, expect, type Page, test } from '@playwright/test'
import { type Auth, authFor, TICKET } from './setup'

// README images (docs/images/*.png, 1280×800). Runs only in the `screenshots` project, on a fresh
// server: `SCREENSHOTS=1 pnpm --filter @sub2api-ticket/e2e exec playwright test --project screenshots`.
// Demo people and data only (example.com addresses, mock-sub2api.ts); nothing real.
const MOCK = 'http://localhost:4100'
const shot = (name: string) => fileURLToPath(new URL(`../docs/images/${name}.png`, import.meta.url))

type Ticket = { number: number }
type Person = { id: string; username: string }

test.describe.configure({ mode: 'serial' })
test.use({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1280, height: 800 } })

let admin: Auth
let alex: Auth
let detailNumber = 0

async function post<T>(
  request: APIRequestContext,
  auth: Auth,
  path: string,
  data: unknown,
  status = 201,
): Promise<T> {
  const res = await request.post(`${TICKET}${path}`, { headers: auth, data })
  expect(res.status(), `${path}: ${await res.text()}`).toBe(status)
  return (await res.json()) as T
}

async function patch(request: APIRequestContext, auth: Auth, number: number, data: unknown) {
  const res = await request.patch(`${TICKET}/api/agent/tickets/${number}`, { headers: auth, data })
  expect(res.ok(), await res.text()).toBeTruthy()
}

async function tag(request: APIRequestContext, auth: Auth, number: number, tags: string[]) {
  const res = await request.put(`${TICKET}/api/agent/tickets/${number}/tags`, {
    headers: auth,
    data: { tags },
  })
  expect(res.ok(), await res.text()).toBeTruthy()
}

/** The ticket app embedded in the mock sub2api page, in English, at `path`. */
async function open(page: Page, as: string, path: string) {
  await page.goto(`${MOCK}/custom/1?as=${as}&lang=en`)
  const frame = page.frameLocator('#ticket')
  await expect(frame.locator('main')).toBeVisible()
  const f = page.frames().find((x) => x.url().startsWith(TICKET))
  if (!f) throw new Error('ticket frame not found')
  if (path !== '/') await f.goto(`${TICKET}${path}`)
  return frame
}

async function capture(page: Page, name: string) {
  // Let late requests (presence, avatars) settle and the caret stop blinking into the picture.
  await page.waitForLoadState('networkidle')
  await page.mouse.move(0, 0)
  await page.screenshot({ path: shot(name), animations: 'disabled', caret: 'hide' })
  expect((await stat(shot(name))).size, `${name}.png size`).toBeLessThanOrEqual(300 * 1024)
}

test.beforeAll(async ({ request }) => {
  admin = await authFor(request, 'demo-admin-token')
  for (const email of ['alex@example.com', 'priya@example.com']) {
    await post(request, admin, '/api/admin/team', { email, role: 'agent' })
  }
  alex = await authFor(request, 'demo-agent-token')
  const priya = await authFor(request, 'demo-agent2-token')
  const jamie = await authFor(request, 'demo-user-token')
  const sam = await authFor(request, 'demo-user2-token')

  const category = async (nameEn: string, nameZh: string, sort: number) =>
    (await post<{ id: string }>(request, admin, '/api/admin/categories', { nameEn, nameZh, sort }))
      .id
  const billing = await category('Billing', '账单', 1)
  const api = await category('API & keys', 'API 与密钥', 2)
  const account = await category('Account', '账户', 3)

  const assignees = await request.get(`${TICKET}/api/agent/assignees`, { headers: admin })
  const people = (await assignees.json()) as Person[]
  const idOf = (name: string) => people.find((p) => p.username === name)?.id ?? ''

  const create = (
    auth: Auth,
    subject: string,
    categoryId: string,
    priority: string,
    body: string,
  ) => post<Ticket>(request, auth, '/api/tickets', { subject, categoryId, priority, body })
  const reply = (auth: Auth, number: number, data: Record<string, unknown>) =>
    post(request, auth, `/api/tickets/${number}/messages`, data)

  // Jamie's tickets (the "My tickets" picture), oldest first.
  const howTo = await create(
    jamie,
    'How do I add a teammate to our workspace?',
    account,
    'low',
    'We would like a second person on our team to see usage and invoices. Is that possible?',
  )
  await patch(request, alex, howTo.number, { assigneeId: idOf('Alex') })
  await reply(alex, howTo.number, {
    body: 'Yes: open **Settings → Members** and invite them by email. They can see usage and invoices but not your API keys.',
    setStatus: 'resolved',
  })

  const invoice = await create(
    jamie,
    'Invoice needs our company VAT number',
    billing,
    'normal',
    'Could you add VAT number EU123456789 to the November invoice? Company: Example Ltd.',
  )
  await patch(request, priya, invoice.number, { assigneeId: idOf('Priya') })
  await reply(priya, invoice.number, {
    body: 'Sure. Is the billing address on file still current?',
    setStatus: 'waiting_user',
  })
  await tag(request, priya, invoice.number, ['invoice'])

  const charged = await create(
    jamie,
    'Charged twice for the December top-up',
    billing,
    'high',
    'My card was charged twice for the same $50 top-up on Dec 3. Order ids: 10421 and 10422.',
  )
  await tag(request, alex, charged.number, ['refund'])

  const key = await create(
    jamie,
    'API key returns 401 after rotation',
    api,
    'urgent',
    [
      'I rotated my API key this morning and every request now fails:',
      '',
      '```',
      'curl https://api.example.com/v1/models -H "Authorization: Bearer sk-…"',
      '{"error":{"code":401,"message":"invalid api key"}}',
      '```',
      '',
      'The old key was deleted. Production is down for us, please help.',
    ].join('\n'),
  )
  detailNumber = key.number
  await patch(request, alex, key.number, { assigneeId: idOf('Alex') })
  await tag(request, alex, key.number, ['api-key', 'outage'])
  await reply(alex, key.number, {
    kind: 'internal',
    body: 'New key was created in the **staging** group. Moving it to the production group fixes the 401.',
  })
  await reply(alex, key.number, {
    body: [
      'Thanks for the details, Jamie. Your new key was created in the *staging* group, which cannot call production models.',
      '',
      'I have moved it to **production**; please try again and let us know.',
    ].join('\n'),
    setStatus: 'waiting_user',
  })
  await reply(jamie, key.number, { body: 'That fixed it, requests go through again. Thank you!' })

  // Other customers (the agent queue).
  const stream = await create(
    sam,
    'Streaming responses stop after 60 seconds',
    api,
    'high',
    'Long completions are cut off at exactly 60 s when streaming. Non-streaming calls are fine.',
  )
  await tag(request, alex, stream.number, ['streaming'])
  const refund = await create(
    sam,
    'Refund for unused balance',
    billing,
    'normal',
    'We are closing the project. Can the remaining balance be refunded?',
  )
  await patch(request, priya, refund.number, { assigneeId: idOf('Priya') })

  // Two finished backups (a scheduled one may already exist on a fresh server).
  for (let i = 0; i < 2; i++) {
    await expect
      .poll(
        async () => {
          const res = await request.get(`${TICKET}/api/admin/backups`, { headers: admin })
          const items = ((await res.json()) as { items: { status: string }[] }).items
          return items.every((b) => b.status === 'done' || b.status === 'failed')
        },
        { timeout: 60_000, intervals: [500] },
      )
      .toBe(true)
    if (i === 0) await post(request, admin, '/api/admin/backups', {}, 202)
  }
})

test('my tickets', async ({ page }) => {
  const frame = await open(page, 'demo-user-token', '/')
  await expect(frame.getByText('Charged twice for the December top-up')).toBeVisible()
  await capture(page, 'my-tickets')
})

test('agent queue', async ({ page }) => {
  const frame = await open(page, 'demo-agent-token', '/agent')
  await frame.locator('[data-test="view-all"]').click()
  await expect(frame.getByText('Streaming responses stop after 60 seconds')).toBeVisible()
  await expect(frame.getByText('How do I add a teammate to our workspace?')).toBeVisible()
  await capture(page, 'agent-queue')
})

test('ticket detail', async ({ page }) => {
  const frame = await open(page, 'demo-agent-token', `/agent/t/${detailNumber}`)
  await expect(frame.getByText('That fixed it, requests go through again.')).toBeVisible()
  await capture(page, 'ticket-detail')
})

test('backups', async ({ page }) => {
  const frame = await open(page, 'demo-admin-token', '/admin/backups')
  await expect(frame.locator('[data-test="backup-row"]').first()).toContainText('Done')
  await expect(frame.locator('#bk-keep')).toHaveValue('30')
  await capture(page, 'backups')
})
