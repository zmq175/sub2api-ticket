import { crc32, deflateSync } from 'node:zlib'
import { expect, type FrameLocator, type Page, test } from '@playwright/test'

const MOCK = 'http://localhost:4100'
const TICKET = 'http://localhost:4101'
const SUBJECT = 'Screenshot attached 📎'

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/** A real, decodable PNG (solid colour). `padTo` appends an ancillary chunk to reach a byte size. */
function png(size = 16, rgb: [number, number, number] = [200, 40, 40], padTo = 0): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(size).fill(rgb).flat())])
  const raw = Buffer.concat(Array(size).fill(row))
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
  ]
  const base = Buffer.concat(parts)
  if (padTo > base.length + 12) {
    parts.push(chunk('tEXt', Buffer.alloc(padTo - base.length - 12, 0x61)))
  }
  parts.push(chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(parts)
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

async function session(request: import('@playwright/test').APIRequestContext, token: string) {
  const res = await request.post(`${TICKET}/api/auth/exchange`, { data: { token } })
  expect(res.ok()).toBeTruthy()
  return ((await res.json()) as { session: string }).session
}

/** Waits until the image has really been decoded by the browser. */
async function expectLoaded(img: ReturnType<FrameLocator['locator']>) {
  await expect(img).toBeVisible()
  await expect
    .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
    .toBeGreaterThan(0)
}

function pasteImage(frame: FrameLocator, bytes: Buffer, name: string) {
  return frame.locator('textarea').evaluate(
    (el, { data, name }) => {
      const dt = new DataTransfer()
      dt.items.add(new File([new Uint8Array(data)], name, { type: 'image/png' }))
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      )
    },
    { data: [...bytes], name },
  )
}

let ticketId = 0
let internalAttachmentId = ''
let adminAuth: { Authorization: string }

test.describe.configure({ mode: 'serial' })
test.use({ locale: 'zh-CN' })

test.beforeAll(async ({ request }) => {
  adminAuth = { Authorization: `Bearer ${await session(request, 'admin-token')}` }
  // Idempotent: flow.spec.ts may already have created these.
  await request.post(`${TICKET}/api/admin/categories`, {
    headers: adminAuth,
    data: { nameZh: '附件问题', nameEn: 'Attachments', sort: 2 },
  })
  await request.post(`${TICKET}/api/admin/team`, {
    headers: adminAuth,
    data: { email: 'agent@e2e.test', role: 'agent' },
  })
})

test('user attaches an image when creating a ticket', async ({ page }) => {
  const { frame, ticketFrame } = await embedded(page, 'user-token')
  await frame.getByRole('link', { name: '新建工单' }).click()
  await frame.locator('select').first().selectOption({ label: '附件问题' })
  await frame.locator('[data-test="subject"]').fill(SUBJECT)
  await frame.locator('textarea').first().fill('See the attached screenshot.')
  await frame.locator('input[type=file]').setInputFiles({
    name: 'shot.png',
    mimeType: 'image/png',
    buffer: png(),
  })
  await expect(frame.locator('[data-test="att-item"]')).toHaveCount(1)
  await frame.getByRole('button', { name: '提交工单' }).click()

  await expect(frame.getByRole('heading', { name: /#\d+/ })).toContainText(SUBJECT)
  await expectLoaded(frame.locator('button img').first())
  ticketId = Number(/\/t\/(\d+)/.exec(ticketFrame().url())?.[1])
  expect(ticketId).toBeGreaterThan(0)
})

test('pasted screenshot is uploaded in a reply', async ({ page }) => {
  const { frame, ticketFrame } = await embedded(page, 'user-token')
  await ticketFrame().goto(`${TICKET}/t/${ticketId}`)
  await expect(frame.locator('button img')).toHaveCount(1)

  await frame.locator('textarea').fill('Second screenshot below')
  await pasteImage(frame, png(24, [30, 90, 200]), 'pasted.png')
  await expect(frame.locator('[data-test="att-item"]')).toHaveCount(1)
  await frame.getByRole('button', { name: '发送' }).click()

  await expect(frame.locator('button img')).toHaveCount(2)
  await expectLoaded(frame.locator('button img').nth(1))
})

test('internal note image is invisible to the requester', async ({ page, browser }) => {
  const { frame, ticketFrame } = await embedded(page, 'agent-token')
  await ticketFrame().goto(`${TICKET}/agent/t/${ticketId}`)
  await expect(frame.locator('button img')).toHaveCount(2)

  await frame.getByRole('button', { name: '内部备注' }).click()
  await frame.locator('textarea').fill('internal evidence')
  await frame.locator('input[type=file]').setInputFiles({
    name: 'internal.png',
    mimeType: 'image/png',
    buffer: png(20, [10, 160, 60]),
  })
  await expect(frame.locator('[data-test="att-item"]')).toHaveCount(1)
  await frame.getByRole('button', { name: '发送' }).click()
  await expect(frame.locator('button img')).toHaveCount(3)
  const src = await frame.locator('button img').nth(2).getAttribute('src')
  internalAttachmentId = /\/api\/files\/([0-9a-f-]{36})/.exec(src ?? '')?.[1] ?? ''
  expect(internalAttachmentId).not.toBe('')

  const ctx = await browser.newContext({ locale: 'zh-CN' })
  const userPage = await ctx.newPage()
  const { frame: uf, ticketFrame: utf } = await embedded(userPage, 'user-token')
  await utf().goto(`${TICKET}/t/${ticketId}`)
  await expect(uf.locator('button img')).toHaveCount(2)
  await expect(uf.getByText('internal evidence')).toHaveCount(0)
  expect(await utf().content()).not.toContain(internalAttachmentId)
  await ctx.close()
})

test('file url is locked down', async ({ page, request }) => {
  const { frame } = await embedded(page, 'user-token')
  await frame.getByRole('link', { name: SUBJECT }).click()
  const src = await frame.locator('button img').first().getAttribute('src')
  expect(src).toMatch(/^\/api\/files\//)

  const ok = await request.get(`${TICKET}${src}`)
  expect(ok.status()).toBe(200)
  expect(ok.headers()['content-security-policy']).toContain('sandbox')
  expect(ok.headers()['x-content-type-options']).toBe('nosniff')

  const bad = await request.get(
    `${TICKET}${(src as string).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))}`,
  )
  expect(bad.status()).toBe(403)
})

test('oversized and svg uploads show errors', async ({ page, request }) => {
  const current = await request.get(`${TICKET}/api/admin/settings/attachments`, {
    headers: adminAuth,
  })
  expect(current.ok()).toBeTruthy()
  const original = await current.json()
  try {
    const put = await request.put(`${TICKET}/api/admin/settings/attachments`, {
      headers: adminAuth,
      data: { ...original, maxBytes: 100 * 1024 },
    })
    expect(put.ok()).toBeTruthy()

    const { frame } = await embedded(page, 'user-token')
    await frame.getByRole('link', { name: '新建工单' }).click()
    await frame.getByLabel('发送原图').check()
    const input = frame.locator('input[type=file]')

    await input.setInputFiles({
      name: 'big.png',
      mimeType: 'image/png',
      buffer: png(16, [1, 2, 3], 150 * 1024),
    })
    await expect(frame.getByRole('alert').filter({ hasText: '超出大小限制' })).toBeVisible()

    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>'
    await input.setInputFiles({ name: 'fake.png', mimeType: 'image/png', buffer: Buffer.from(svg) })
    await expect(frame.getByRole('alert').filter({ hasText: '仅支持' })).toBeVisible()
  } finally {
    await request.put(`${TICKET}/api/admin/settings/attachments`, {
      headers: adminAuth,
      data: original,
    })
  }
})
