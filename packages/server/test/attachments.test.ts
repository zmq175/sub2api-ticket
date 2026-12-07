import { afterAll, describe, expect, test, vi } from 'vitest'
import { attachmentsByMessage } from '../src/domain/attachments'
import { createMemoryStore } from '../src/storage/memory'
import { isAttachmentKey } from '../src/storage/types'
import { cat, GPS_SENTINEL, hasBytes, makeJpegWithGps, makePng } from './attachment-fixtures'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

const MiB = 1024 * 1024
// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('attachments (%s)', (d) => {
  async function setup() {
    const storage = createMemoryStore()
    const keys: string[] = []
    const origPut = storage.put.bind(storage)
    storage.put = async (k, data, ct) => {
      keys.push(k)
      return origPut(k, data, ct)
    }
    const c = await createTestContext({ dialect: d, storage })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const other = await loginAs(c, { id: 11, email: 'o@x.com' })
    const admin = await loginAs(c, { id: 12, email: 'admin@x.com', role: 'admin' })
    const upload = (
      s: { session: string },
      body: Uint8Array | string,
      headers: Record<string, string> = {},
    ) =>
      c.app.request('/api/attachments', {
        method: 'POST',
        headers: { authorization: `Bearer ${s.session}`, ...headers },
        body: body as BodyInit,
      })
    const setSettings = async (patch: Record<string, unknown>) => {
      const r = await c.app.request('/api/admin/settings/attachments', {
        method: 'PUT',
        headers: { authorization: `Bearer ${admin.session}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          maxBytes: 10 * MiB,
          maxPerMessage: 6,
          dailyBytesPerUser: 100 * MiB,
          clientCompression: true,
          ...patch,
        }),
      })
      expect(r.status).toBe(200)
    }
    const get = (s: { session: string }, path: string, method = 'GET') =>
      c.app.request(path, { method, headers: { authorization: `Bearer ${s.session}` } })
    return { ...c, storage, keys, user, other, admin, upload, setSettings, get }
  }

  test('upload stores stripped bytes under att/yyyy/mm/uuid', async () => {
    const { upload, user, storage, keys, db, deps } = await setup()
    const input = makeJpegWithGps()
    expect(hasBytes(input, GPS_SENTINEL)).toBe(true)
    const r = await upload(user, input, { 'x-filename': 'a.jpg', 'content-type': 'image/jpeg' })
    expect(r.status).toBe(201)
    const dto = await j(r)
    expect(keys).toHaveLength(1)
    expect(keys[0]).toMatch(/^att\/\d{4}\/\d{2}\/[0-9a-f-]{36}$/)
    // The generator and the read-side check (isAttachmentKey) agree.
    expect(isAttachmentKey(keys[0] as string)).toBe(true)
    expect(keys[0]).toContain(`att/${new Date(deps.now()).getUTCFullYear()}/`)
    const stored = await storage.get(keys[0] as string)
    const bytes = new Uint8Array(await new Response(stored?.body).arrayBuffer())
    expect(hasBytes(bytes, GPS_SENTINEL)).toBe(false)
    expect(dto).toMatchObject({
      mime: 'image/jpeg',
      width: 5,
      height: 7,
      size: bytes.length,
      filename: 'a.jpg',
    })
    expect(dto.size).toBeLessThan(input.length)
    expect(dto.url).toMatch(/^\/api\/files\/.+\?exp=\d+&sig=[\w-]+&g=0$/)
    const row = await db.selectFrom('attachments').selectAll().executeTakeFirstOrThrow()
    expect(row).toMatchObject({
      id: dto.id,
      uploaderId: user.userId,
      storageKey: keys[0],
      mime: 'image/jpeg',
      messageId: null,
      ticketId: null,
      linkedAt: null,
    })
    expect(Number(row.size)).toBe(bytes.length)
  })

  test('rejects svg and html disguised as png', async () => {
    const { upload, user, keys, db } = await setup()
    const r = await upload(user, '<svg onload=alert(1)>', {
      'x-filename': 'a.png',
      'content-type': 'image/png',
    })
    expect(r.status).toBe(415)
    expect((await j(r)).error.code).toBe('ATTACHMENT_TYPE_UNSUPPORTED')
    expect(keys).toHaveLength(0)
    expect(await db.selectFrom('attachments').selectAll().execute()).toHaveLength(0)
  })

  test('empty body is 400 ATTACHMENT_EMPTY and requires auth', async () => {
    const { upload, user, app } = await setup()
    const r = await upload(user, new Uint8Array())
    expect(r.status).toBe(400)
    expect((await j(r)).error.code).toBe('ATTACHMENT_EMPTY')
    expect(
      (await app.request('/api/attachments', { method: 'POST', body: makePng() })).status,
    ).toBe(401)
  })

  test('enforces configured max size', async () => {
    const { upload, user, setSettings, keys } = await setup()
    await setSettings({ maxBytes: 100 * 1024 })
    const r = await upload(user, new Uint8Array(100 * 1024 + 1))
    expect(r.status).toBe(413)
    expect((await j(r)).error.code).toBe('ATTACHMENT_TOO_LARGE')
    expect(keys).toHaveLength(0)
    const ok = await upload(user, makePng(100 * 1024 - 200))
    expect(ok.status).toBe(201)
  })

  test('bodies over the 25 MiB hard limit are 413 ATTACHMENT_TOO_LARGE', async () => {
    const { upload, user } = await setup()
    const r = await upload(user, new Uint8Array(25 * MiB + 1))
    expect(r.status).toBe(413)
    expect((await j(r)).error.code).toBe('ATTACHMENT_TOO_LARGE')
  })

  test('json body limit still applies elsewhere', async () => {
    const { app, user } = await setup()
    const r = await app.request('/api/tickets', {
      method: 'POST',
      headers: { authorization: `Bearer ${user.session}`, 'content-type': 'application/json' },
      body: JSON.stringify({ subject: 's', body: 'x'.repeat(200 * 1024) }),
    })
    expect(r.status).toBe(413)
    expect((await j(r)).error.code).toBe('PAYLOAD_TOO_LARGE')
  })

  test('daily byte quota', async () => {
    const { upload, user, other, setSettings } = await setup()
    await setSettings({ dailyBytesPerUser: 1 * MiB })
    const big = makePng(400 * 1024)
    expect((await upload(user, big)).status).toBe(201)
    expect((await upload(user, big)).status).toBe(201)
    const r = await upload(user, big)
    expect(r.status).toBe(429)
    expect((await j(r)).error.code).toBe('UPLOAD_QUOTA_EXCEEDED')
    expect((await upload(other, big)).status).toBe(201)
  })

  const counters = async (db: Awaited<ReturnType<typeof setup>>['db'], userId: string) => {
    const rows = await db.selectFrom('rateLimits').selectAll().execute()
    const get = (k: string) => Number(rows.find((r) => r.key === k)?.count ?? 0)
    return { count: get(`upload-count:${userId}`), bytes: get(`upload-bytes:${userId}`) }
  }

  test('an over-quota attempt does not use up the remaining headroom', async () => {
    const { upload, user, setSettings, db } = await setup()
    await setSettings({ dailyBytesPerUser: 1 * MiB })
    const small = makePng(400 * 1024)
    expect((await upload(user, small)).status).toBe(201)
    const before = await counters(db, user.userId)
    const r = await upload(user, makePng(700 * 1024))
    expect(r.status).toBe(429)
    expect((await j(r)).error.code).toBe('UPLOAD_QUOTA_EXCEEDED')
    expect(await counters(db, user.userId)).toEqual(before) // count refunded, bytes never charged
    expect((await upload(user, small)).status).toBe(201)
    expect((await upload(user, small)).status).toBe(429)
  })

  test('bytes-quota rejection stays 429 even when the count refund throws', async () => {
    const { upload, user, setSettings, deps, logs } = await setup()
    await setSettings({ dailyBytesPerUser: 1 * MiB })
    const realDb = deps.db
    deps.db = new Proxy(realDb, {
      get(t, prop) {
        if (prop === 'updateTable') {
          return () => {
            throw new Error('refund down')
          }
        }
        const v = Reflect.get(t, prop, t)
        return typeof v === 'function' ? v.bind(t) : v
      },
    })
    try {
      const r = await upload(user, makePng(1100 * 1024))
      expect(r.status).toBe(429)
      expect((await j(r)).error.code).toBe('UPLOAD_QUOTA_EXCEEDED')
      expect(logs.some((l) => l.includes('refund'))).toBe(true)
    } finally {
      deps.db = realDb
    }
  })

  test('storage failure refunds both counters', async () => {
    const { upload, user, storage, db, setSettings } = await setup()
    await setSettings({ dailyBytesPerUser: 1 * MiB })
    const orig = storage.put
    storage.put = async () => {
      throw new Error('bucket down')
    }
    const big = makePng(900 * 1024)
    expect((await upload(user, big)).status).toBe(503)
    expect(await counters(db, user.userId)).toEqual({ count: 0, bytes: 0 })
    storage.put = orig
    expect((await upload(user, big)).status).toBe(201)
  })

  test('insert failure refunds both counters', async () => {
    const { upload, user, db } = await setup()
    await db.schema.dropTable('attachments').execute()
    expect((await upload(user, makePng())).status).toBe(500)
    expect(await counters(db, user.userId)).toEqual({ count: 0, bytes: 0 })
  })

  test('daily upload count limit is RATE_LIMITED and resets after 24h', async () => {
    const { upload, user, db, deps } = await setup()
    await db
      .insertInto('rateLimits')
      .values({ key: `upload-count:${user.userId}`, windowStart: deps.now(), count: 300 })
      .execute()
    const r = await upload(user, makePng())
    expect(r.status).toBe(429)
    expect((await j(r)).error.code).toBe('RATE_LIMITED')
    expect((await counters(db, user.userId)).count).toBe(300)
    // sessions only live 12h, so age the window instead of advancing the clock
    await db
      .updateTable('rateLimits')
      .set({ windowStart: deps.now() - 24 * 3600 * 1000 })
      .execute()
    expect((await upload(user, makePng())).status).toBe(201)
  })

  test('corrupt image is 422', async () => {
    const { upload, user, keys } = await setup()
    const png = makePng()
    const truncated = png.slice(0, 40) // valid signature + IHDR, then a cut-off chunk
    const r = await upload(user, cat(truncated, [0, 0, 1, 0, 0x49, 0x44, 0x41, 0x54]))
    expect(r.status).toBe(422)
    expect((await j(r)).error.code).toBe('ATTACHMENT_CORRUPT')
    expect(keys).toHaveLength(0)
  })

  test('absurd dimensions are 422 ATTACHMENT_CORRUPT', async () => {
    const { upload, user, keys } = await setup()
    const png = makePng()
    new DataView(png.buffer).setUint32(16, 0xffffffff) // IHDR width
    const r = await upload(user, png)
    expect(r.status).toBe(422)
    expect((await j(r)).error.code).toBe('ATTACHMENT_CORRUPT')
    expect(keys).toHaveLength(0)
  })

  test('sanitizes filename', async () => {
    const { upload, user } = await setup()
    const name = async (h: string | null) => {
      const r = await upload(user, makePng(), h === null ? {} : { 'x-filename': h })
      expect(r.status).toBe(201)
      return (await j(r)).filename
    }
    expect(await name('..%2F..%2Fetc%2Fpasswd')).toBe('passwd')
    expect(await name('C%3A%5Cdir%5Cpic.png')).toBe('pic.png')
    expect(await name('%E5%9B%BE.png')).toBe('图.png')
    expect(await name('%ZZ')).toBeNull()
    expect(await name(null)).toBeNull()
    expect(await name('%0Aa%00b%20')).toBe('ab')
    expect(await name('%2F')).toBeNull()
    expect(Array.from((await name('a'.repeat(300))) as string)).toHaveLength(200)
    expect(Array.from((await name(encodeURIComponent('😀'.repeat(300)))) as string)).toHaveLength(
      200,
    )
    // bidi embedding/override/isolate controls (U+202A–U+202E, U+2066–U+2069) are dropped
    const bidi = [
      '\u202a',
      '\u202b',
      '\u202c',
      '\u202d',
      '\u202e',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
    ]
    for (const ch of bidi) {
      expect(await name(encodeURIComponent(`invoice${ch}gnp.exe`))).toBe('invoicegnp.exe')
    }
    expect(await name(encodeURIComponent('\u202e\u2066'))).toBeNull()
    // other non-ASCII text is kept
    expect(await name(encodeURIComponent('שלום.png'))).toBe('שלום.png')
  })

  test('the attachment URLs of a response are signed in parallel', async () => {
    const c = await setup()
    const categoryId = await seedCategory(c)
    const ids: string[] = []
    for (let i = 0; i < 3; i++) ids.push((await j(await c.upload(c.user, makePng()))).id)
    const created = await c.app.request('/api/tickets', {
      method: 'POST',
      headers: { authorization: `Bearer ${c.user.session}`, 'content-type': 'application/json' },
      body: JSON.stringify({ subject: 's', categoryId, body: 'b', attachmentIds: ids }),
    })
    expect(created.status).toBe(201)
    const row = await c.db
      .selectFrom('attachments')
      .select('messageId')
      .where('id', '=', ids[0] as string)
      .executeTakeFirstOrThrow()
    let inFlight = 0
    let maxInFlight = 0
    const realSign = crypto.subtle.sign.bind(crypto.subtle)
    const spy = vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...a) => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      return realSign(...a)
    })
    try {
      const byMessage = await attachmentsByMessage(c.deps, [row.messageId as string])
      expect(byMessage.get(row.messageId as string)?.map((a) => a.id)).toEqual(ids)
    } finally {
      spy.mockRestore()
    }
    expect(maxInFlight).toBe(3)
  })

  test('storage failure is 503 STORAGE_UNAVAILABLE and leaves no row', async () => {
    const { upload, user, storage, db, logs } = await setup()
    storage.put = async () => {
      throw new Error('bucket down')
    }
    const r = await upload(user, makePng())
    expect(r.status).toBe(503)
    expect((await j(r)).error.code).toBe('STORAGE_UNAVAILABLE')
    expect(logs.join('\n')).toContain('bucket down')
    expect(await db.selectFrom('attachments').selectAll().execute()).toHaveLength(0)
  })

  test('insert failure removes the stored object', async () => {
    const { upload, user, storage, keys, db } = await setup()
    await db.schema.dropTable('attachments').execute()
    const r = await upload(user, makePng())
    expect(r.status).toBe(500)
    expect(keys).toHaveLength(1)
    expect(await storage.get(keys[0] as string)).toBeNull()
  })

  test('config endpoint reflects settings', async () => {
    const { get, user, setSettings } = await setup()
    await setSettings({ maxBytes: 200 * 1024, maxPerMessage: 2, clientCompression: false })
    const r = await get(user, '/api/attachments/config')
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({
      maxBytes: 200 * 1024,
      maxPerMessage: 2,
      clientCompression: false,
      mimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    })
  })

  test('file url serves bytes with locked-down headers', async () => {
    const { upload, user, app, storage, keys } = await setup()
    const dto = await j(await upload(user, makePng(), { 'x-filename': '%E5%9B%BE.png' }))
    const r = await app.request(dto.url)
    expect(r.status).toBe(200)
    const stored = await storage.get(keys[0] as string)
    const expected = new Uint8Array(await new Response(stored?.body).arrayBuffer())
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(expected)
    const expectHeaders = (res: Response) => {
      expect(res.headers.get('content-type')).toBe('image/png')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(res.headers.get('cache-control')).toBe('private, max-age=600')
      expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin')
      expect(res.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''%E5%9B%BE.png")
      expect(res.headers.get('content-length')).toBe(String(expected.length))
    }
    expectHeaders(r)
    const h = await app.request(dto.url, { method: 'HEAD' })
    expect(h.status).toBe(200)
    expect(await h.text()).toBe('')
    expectHeaders(h)
  })

  test('content-disposition is plain inline without a filename', async () => {
    const { upload, user, app } = await setup()
    const dto = await j(await upload(user, makePng()))
    expect((await app.request(dto.url)).headers.get('content-disposition')).toBe('inline')
  })

  test('tampered or expired file url is 403', async () => {
    const { upload, user, app, advance } = await setup()
    const a = await j(await upload(user, makePng()))
    const b = await j(await upload(user, makePng()))
    const code = async (url: string) => {
      const r = await app.request(url)
      return [r.status, (await j(r)).error.code]
    }
    const u = new URL(a.url, 'http://x')
    const sig = u.searchParams.get('sig') as string
    const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1)
    expect(await code(`/api/files/${a.id}?exp=${a.expiresAt}&sig=${flipped}`)).toEqual([
      403,
      'FILE_LINK_INVALID',
    ])
    expect(await code(`/api/files/${b.id}?exp=${a.expiresAt}&sig=${sig}`)).toEqual([
      403,
      'FILE_LINK_INVALID',
    ])
    expect(await code(`/api/files/${a.id}`)).toEqual([403, 'FILE_LINK_INVALID'])
    advance(16 * 60 * 1000)
    expect(await code(a.url)).toEqual([403, 'FILE_LINK_EXPIRED'])
  })

  test('valid link to a missing row or object is 404', async () => {
    const { upload, user, app, storage, keys, deps } = await setup()
    const a = await j(await upload(user, makePng()))
    await storage.delete(keys[0] as string)
    const r = await app.request(a.url)
    expect(r.status).toBe(404)
    expect((await j(r)).error.code).toBe('ATTACHMENT_NOT_FOUND')
    const { signFileUrl } = await import('../src/security/file-url')
    const ghost = await signFileUrl(deps.env.APP_SECRET, 'nope', deps.now(), 0)
    expect((await app.request(ghost.url)).status).toBe(404)
  })

  test('a row pointing at a backup segment is never served or deleted from storage', async () => {
    const { upload, user, app, get, db, storage, logs } = await setup()
    const segment = 'backups/0190a5c0-0000-7000-8000-000000000001/00000.part'
    await storage.put(segment, new Uint8Array([1, 2, 3]), 'application/octet-stream')
    const calls: string[] = []
    const origGet = storage.get.bind(storage)
    const origDelete = storage.delete.bind(storage)
    storage.get = async (k) => {
      calls.push(`get ${k}`)
      return origGet(k)
    }
    storage.delete = async (k) => {
      calls.push(`delete ${k}`)
      return origDelete(k)
    }
    const a = await j(await upload(user, makePng()))
    await db
      .updateTable('attachments')
      .set({ storageKey: segment })
      .where('id', '=', a.id)
      .execute()

    for (const method of ['GET', 'HEAD']) {
      const r = await app.request(a.url, { method })
      expect(r.status).toBe(404)
      if (method === 'GET') expect((await j(r)).error.code).toBe('ATTACHMENT_NOT_FOUND')
    }
    expect((await get(user, `/api/attachments/${a.id}`, 'DELETE')).status).toBe(204)
    expect(calls).toEqual([])
    expect(await origGet(segment)).not.toBeNull()
    expect(logs.some((l) => l.includes('non-attachment storage key') && l.includes(segment))).toBe(
      true,
    )
  })

  test('delete own unlinked attachment', async () => {
    const { upload, user, other, get, db, storage, keys } = await setup()
    const a = await j(await upload(user, makePng()))
    expect((await get(other, `/api/attachments/${a.id}`, 'DELETE')).status).toBe(404)
    expect(await db.selectFrom('attachments').selectAll().execute()).toHaveLength(1)
    const r = await get(user, `/api/attachments/${a.id}`, 'DELETE')
    expect(r.status).toBe(204)
    expect(await db.selectFrom('attachments').selectAll().execute()).toHaveLength(0)
    expect(await storage.get(keys[0] as string)).toBeNull()
    const again = await get(user, `/api/attachments/${a.id}`, 'DELETE')
    expect(again.status).toBe(404)
    expect((await j(again)).error.code).toBe('ATTACHMENT_NOT_FOUND')
  })

  test('delete of a linked attachment is 409 ATTACHMENT_IN_USE', async () => {
    const { upload, user, get, db, storage, keys, createTicketMessage } = await setupWithMessage()
    const a = await j(await upload(user, makePng()))
    await db
      .updateTable('attachments')
      .set({ messageId: await createTicketMessage() })
      .execute()
    const r = await get(user, `/api/attachments/${a.id}`, 'DELETE')
    expect(r.status).toBe(409)
    expect((await j(r)).error.code).toBe('ATTACHMENT_IN_USE')
    expect(await db.selectFrom('attachments').selectAll().execute()).toHaveLength(1)
    expect(await storage.get(keys[0] as string)).not.toBeNull()
  })

  test('object delete failure after row delete is only logged', async () => {
    const { upload, user, get, storage, logs, db } = await setup()
    const a = await j(await upload(user, makePng()))
    storage.delete = async () => {
      throw new Error('s3 flaky')
    }
    expect((await get(user, `/api/attachments/${a.id}`, 'DELETE')).status).toBe(204)
    expect(await db.selectFrom('attachments').selectAll().execute()).toHaveLength(0)
    expect(logs.join('\n')).toContain('s3 flaky')
  })

  async function setupWithMessage() {
    const s = await setup()
    const createTicketMessage = async () => {
      const { seedCategory } = await import('./helpers')
      const categoryId = await seedCategory(s)
      const r = await s.app.request('/api/tickets', {
        method: 'POST',
        headers: { authorization: `Bearer ${s.user.session}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 's', categoryId, body: 'b' }),
      })
      expect(r.status).toBe(201)
      const m = await s.db.selectFrom('messages').select('id').executeTakeFirstOrThrow()
      return m.id
    }
    return { ...s, createTicketMessage }
  }
})
