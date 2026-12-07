import { gunzipSync } from 'node:zlib'
import { DOWNLOAD_LINK_TTL_MS } from '@sub2api-ticket/shared'
import { afterAll, describe, expect, test } from 'vitest'
import { backupFileName, backupTick, segmentKey } from '../src/backup/job'
import { parseTar } from '../src/backup/tar'
import { putBackupSettings } from '../src/domain/backup-settings'
import { uuidv7 } from '../src/ids'
import { signBackupUrl, verifyBackupUrl } from '../src/security/backup-url'
import { createMemoryStore } from '../src/storage/memory'
import type { BlobStore } from '../src/storage/types'
import {
  closeAll,
  createTestContext,
  dialectsUnderTest,
  linkSession,
  loginAs,
  seedCategory,
} from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

/**
 * The download error page renders inside sub2api's iframe (the admin works there), so it keeps the
 * app's frame-ancestors (the sub2api origin), not 'none' (amends ruling T3-4).
 */
const DOWNLOAD_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors https://sub2api.test"

async function bytesOf(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(body).arrayBuffer())
}

async function* once(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield data
}

describe('backup url signing', () => {
  const SECRET = 'backup-url-secret-backup-url-secret-0123'
  const parse = (url: string) => {
    const u = new URL(url, 'http://x')
    return {
      path: u.pathname,
      u: u.searchParams.get('u') as string,
      exp: u.searchParams.get('exp') as string,
      sig: u.searchParams.get('sig') as string,
    }
  }

  test('5-minute expiry, bound to backup and user, own key', async () => {
    const id = uuidv7()
    const user = uuidv7()
    const s = await signBackupUrl(SECRET, id, user, 1000)
    expect(s.expiresAt).toBe(1000 + DOWNLOAD_LINK_TTL_MS)
    const p = parse(s.url)
    expect(p.path).toBe(`/api/backup-download/${id}`)
    expect(p.u).toBe(user)
    expect(p.exp).toBe(String(s.expiresAt))
    expect(await verifyBackupUrl(SECRET, id, user, p.exp, p.sig, s.expiresAt)).toBe(true)
    expect(await verifyBackupUrl(SECRET, id, user, p.exp, p.sig, s.expiresAt + 1)).toBe(false)
    expect(await verifyBackupUrl(SECRET, uuidv7(), user, p.exp, p.sig, 1000)).toBe(false)
    expect(await verifyBackupUrl(SECRET, id, uuidv7(), p.exp, p.sig, 1000)).toBe(false)
    expect(await verifyBackupUrl(SECRET, id, user, String(s.expiresAt + 1), p.sig, 1000)).toBe(
      false,
    )
    expect(await verifyBackupUrl(`${SECRET}x`, id, user, p.exp, p.sig, 1000)).toBe(false)
    // a dot would let another (id, user) split sign the same message
    expect(await verifyBackupUrl(SECRET, `${id}.x`, user, p.exp, p.sig, 1000)).toBe(false)
    expect(await verifyBackupUrl(SECRET, id, user, p.exp, '', 1000)).toBe(false)
  })
})

describe.each(dialectsUnderTest())('backup endpoints (%s)', (d) => {
  async function setup() {
    const inner = createMemoryStore()
    /** Keys read from storage, in order. */
    const gets: string[] = []
    const storage: BlobStore = {
      ...inner,
      get: (key) => {
        gets.push(key)
        return inner.get(key)
      },
    }
    const c = await createTestContext({ dialect: d, storage })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const agent = await loginAs(c, { id: 2, email: 'agent@x.com', role: 'agent' })
    const user = await loginAs(c, { id: 3, email: 'user@x.com' })
    // no scheduled job appears behind the tests' back
    await putBackupSettings(c.deps, admin.userId, {
      enabled: false,
      time: '03:00',
      keep: 30,
      includeAttachments: false,
    })
    const req = (
      s: { session: string },
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) =>
      c.app.request(path, {
        method,
        headers: {
          authorization: `Bearer ${s.session}`,
          'content-type': 'application/json',
          ...headers,
        },
        body:
          body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      })
    /** A finished backup; `segmentBytes` small enough splits it into several segments. */
    const doneBackup = async (segmentBytes?: number) => {
      const r = await req(admin, 'POST', '/api/admin/backups', {})
      expect(r.status).toBe(202)
      const dto = await j(r)
      await backupTick(c.deps, segmentBytes ? { budget: { segmentBytes } } : {})
      const row = await c.db
        .selectFrom('backups')
        .selectAll()
        .where('id', '=', dto.id)
        .executeTakeFirstOrThrow()
      expect(row.status).toBe('done')
      return row
    }
    const linkFor = async (id: string, s = admin) => {
      const r = await req(s, 'POST', `/api/admin/backups/${id}/download-link`)
      expect(r.status).toBe(200)
      return (await j(r)) as { url: string; expiresAt: number }
    }
    const segmentsOf = async (id: string, n: number) => {
      const out: Uint8Array[] = []
      for (let i = 0; i < n; i++) {
        const obj = await storage.get(segmentKey(id, i))
        if (!obj) throw new Error(`segment ${i} missing`)
        out.push(await bytesOf(obj.body))
      }
      return out
    }
    const audits = (targetId: string) =>
      c.db
        .selectFrom('auditLogs')
        .select(['action', 'actorId', 'dataJson'])
        .where('targetId', '=', targetId)
        .orderBy('createdAt')
        .orderBy('id')
        .execute()
    return { ...c, storage, gets, admin, agent, user, req, doneBackup, linkFor, segmentsOf, audits }
  }

  /** The download error page: HTML with the code, a way back, no external resources. */
  async function expectErrorPage(r: Response, status: number, code: string) {
    expect(r.status).toBe(status)
    expect(r.headers.get('content-type')).toMatch(/^text\/html; charset=utf-8/i)
    expect(r.headers.get('content-security-policy')).toBe(DOWNLOAD_CSP)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(r.headers.get('content-disposition')).toBeNull()
    const html = await r.text()
    expect(html).toMatch(/^<!doctype html>/i)
    expect(html).toContain(code)
    expect(html).toContain('href="/admin/backups"')
    expect(html).not.toMatch(/<(script|img|link|iframe)\b/i)
    expect(html).not.toMatch(/https?:/)
    return html
  }

  test('admin lists, creates (202 queued), deletes (202) and gets a download link; each writes its audit entry', async () => {
    const c = await setup()
    expect(await j(await c.req(c.admin, 'GET', '/api/admin/backups'))).toEqual({ items: [] })

    const created = await c.req(c.admin, 'POST', '/api/admin/backups', {
      includeAttachments: true,
    })
    expect(created.status).toBe(202)
    const dto = await j(created)
    expect(dto).toMatchObject({
      status: 'queued',
      trigger: 'manual',
      includeAttachments: true,
      createdBy: { id: c.admin.userId, name: expect.any(String) },
      sizeBytes: 0,
      summary: null,
      error: null,
    })
    expect(await c.audits(dto.id)).toEqual([
      {
        action: 'backup.create',
        actorId: c.admin.userId,
        dataJson: JSON.stringify({ includeAttachments: true }),
      },
    ])
    // one active job at a time
    const again = await c.req(c.admin, 'POST', '/api/admin/backups', {})
    expect(again.status).toBe(409)
    expect((await j(again)).error.code).toBe('BACKUP_RUNNING')
    // an empty body means no attachments
    await backupTick(c.deps)
    c.advance(1000)
    const plain = await c.req(c.admin, 'POST', '/api/admin/backups', '')
    expect(plain.status).toBe(202)
    const plainDto = await j(plain)
    expect(plainDto.includeAttachments).toBe(false)
    await backupTick(c.deps)

    const list = await j(await c.req(c.admin, 'GET', '/api/admin/backups'))
    expect(list.items.map((b: { id: string }) => b.id)).toEqual([plainDto.id, dto.id])
    expect(list.items[1]).toMatchObject({ status: 'done', createdBy: { id: c.admin.userId } })

    const link = await c.req(c.admin, 'POST', `/api/admin/backups/${dto.id}/download-link`)
    expect(link.status).toBe(200)
    const { url, expiresAt } = await j(link)
    expect(expiresAt).toBe(c.deps.now() + DOWNLOAD_LINK_TTL_MS)
    expect(url).toMatch(
      new RegExp(
        `^/api/backup-download/${dto.id}\\?u=${c.admin.userId}&exp=${expiresAt}&sig=[A-Za-z0-9_-]{43}$`,
      ),
    )
    expect(url).not.toContain(c.admin.session)
    expect(link.headers.get('cache-control')).toBe('no-store')

    const del = await c.req(c.admin, 'DELETE', `/api/admin/backups/${dto.id}`)
    expect(del.status).toBe(202)
    expect(await j(del)).toEqual({ ok: true })
    // exactly one entry per action: the routes do not audit on top of the job functions
    expect(await c.audits(dto.id)).toEqual([
      expect.objectContaining({ action: 'backup.create' }),
      { action: 'backup.download', actorId: c.admin.userId, dataJson: null },
      { action: 'backup.delete', actorId: c.admin.userId, dataJson: null },
    ])
    const after = await j(await c.req(c.admin, 'GET', '/api/admin/backups'))
    expect(after.items.find((b: { id: string }) => b.id === dto.id).status).toBe('deleting')

    const missing = await c.req(c.admin, 'DELETE', `/api/admin/backups/${uuidv7()}`)
    expect(missing.status).toBe(404)
    expect((await j(missing)).error.code).toBe('BACKUP_NOT_FOUND')
  })

  test('agent, user and link session get 403 on every /api/admin/backups route and on /settings/backup', async () => {
    const c = await setup()
    const row = await c.doneBackup()
    // the admin's own link session: the scope blocks it even though the user is an admin
    const categoryId = await seedCategory(c)
    const t = await j(
      await c.req(c.admin, 'POST', '/api/tickets', { subject: 'Hi', categoryId, body: 'x' }),
    )
    const scoped = await linkSession(c, {
      ticketId: t.id,
      number: t.number,
      userId: c.admin.userId,
    })
    const routes: [string, string, unknown?][] = [
      ['GET', '/api/admin/backups'],
      ['POST', '/api/admin/backups', {}],
      ['DELETE', `/api/admin/backups/${row.id}`],
      ['POST', `/api/admin/backups/${row.id}/download-link`],
      ['GET', '/api/admin/settings/backup'],
      [
        'PUT',
        '/api/admin/settings/backup',
        { enabled: true, time: '03:00', keep: 30, includeAttachments: false },
      ],
    ]
    const before = await c.db.selectFrom('auditLogs').select('id').execute()
    for (const [method, path, body] of routes) {
      for (const [s, code] of [
        [c.agent, 'FORBIDDEN'],
        [c.user, 'FORBIDDEN'],
        [scoped, 'SCOPE_RESTRICTED'],
      ] as const) {
        const r = await c.req(s, method, path, body)
        expect(r.status, `${method} ${path} ${code}`).toBe(403)
        expect((await j(r)).error.code).toBe(code)
      }
    }
    expect(await c.db.selectFrom('auditLogs').select('id').execute()).toHaveLength(before.length)
    expect(await c.db.selectFrom('backups').select('status').execute()).toEqual([
      { status: 'done' },
    ])
  })

  test('download streams the concatenated segments with Content-Length, attachment disposition, no-store and nosniff', async () => {
    const c = await setup()
    const row = await c.doneBackup(512)
    expect(row.segments).toBeGreaterThanOrEqual(3)
    const segments = await c.segmentsOf(row.id, row.segments)
    const expected = Buffer.concat(segments)
    expect(row.sizeBytes).toBe(expected.length)

    const { url } = await c.linkFor(row.id)
    // a plain browser navigation: no Authorization header
    const r = await c.app.request(url)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('application/gzip')
    expect(r.headers.get('content-length')).toBe(String(row.sizeBytes))
    expect(r.headers.get('content-disposition')).toBe(
      `attachment; filename="${backupFileName(row)}"`,
    )
    expect(backupFileName(row)).toMatch(/^sub2api-ticket-backup-\d{8}-\d{6}-[0-9a-f]{8}\.tar\.gz$/)
    expect(r.headers.get('cache-control')).toBe('no-store')
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
    expect(r.headers.get('referrer-policy')).toBe('no-referrer')
    const body = new Uint8Array(await r.arrayBuffer())
    expect(Buffer.from(body).equals(expected)).toBe(true)

    // what `tar tzf` would list
    const names: string[] = []
    for await (const e of parseTar(once(new Uint8Array(gunzipSync(body))))) names.push(e.name)
    expect(names[0]).toBe('manifest.json')
    expect(names.at(-1)).toBe('summary.json')
    expect(names).toContain('tables/users/00001.jsonl')

    // HEAD: the same headers, no body, and storage is never touched
    c.gets.length = 0
    const head = await c.app.request(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    for (const h of [
      'content-type',
      'content-length',
      'content-disposition',
      'cache-control',
      'x-content-type-options',
    ]) {
      expect(head.headers.get(h), h).toBe(r.headers.get(h))
    }
    expect((await head.arrayBuffer()).byteLength).toBe(0)
    expect(c.gets).toEqual([])
  })

  test('download link: expired, tampered sig, other backup id, other user id → 403 DOWNLOAD_LINK_INVALID', async () => {
    const c = await setup()
    const row = await c.doneBackup()
    const other = await c.doneBackup()
    const admin2 = await loginAs(c, { id: 9, email: 'admin2@x.com', role: 'admin' })
    const { url } = await c.linkFor(row.id)
    const u = new URL(url, 'http://x')
    const variant = (f: (q: URLSearchParams, path: string) => string) => {
      const q = new URLSearchParams(u.search)
      const path = f(q, u.pathname)
      return `${path}?${q}`
    }
    const flipped = (s: string) => `${s.slice(0, 10)}${s[10] === 'A' ? 'B' : 'A'}${s.slice(11)}`
    const bad = [
      variant((q, p) => {
        q.set('sig', flipped(q.get('sig') as string))
        return p
      }),
      variant(() => `/api/backup-download/${other.id}`),
      variant((q, p) => {
        q.set('u', admin2.userId)
        return p
      }),
      variant((q, p) => {
        q.set('exp', String(Number(q.get('exp')) + 60_000))
        return p
      }),
      variant((q, p) => {
        q.delete('sig')
        return p
      }),
      `/api/backup-download/${row.id}`,
    ]
    for (const b of bad) {
      await expectErrorPage(await c.app.request(b), 403, 'DOWNLOAD_LINK_INVALID')
      // the admin's bearer session never stands in for the signature
      await expectErrorPage(
        await c.app.request(b, { headers: { authorization: `Bearer ${c.admin.session}` } }),
        403,
        'DOWNLOAD_LINK_INVALID',
      )
    }

    // valid up to and including exp, then rejected
    c.advance(DOWNLOAD_LINK_TTL_MS)
    const last = await c.app.request(url)
    expect(last.status).toBe(200)
    await last.arrayBuffer()
    c.advance(1)
    const html = await expectErrorPage(
      await c.app.request(url, { headers: { 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' } }),
      403,
      'DOWNLOAD_LINK_INVALID',
    )
    expect(html).toContain('lang="zh-CN"')
    expect(html).toContain('下载链接无效或已过期')
    const en = await expectErrorPage(
      await c.app.request(url, { headers: { 'accept-language': 'en-US,en;q=0.9,zh;q=0.5' } }),
      403,
      'DOWNLOAD_LINK_INVALID',
    )
    expect(en).toContain('lang="en"')
    expect(en).toContain('The download link is invalid or has expired')
  })

  test('download link of an admin who was since demoted to agent → 403 DOWNLOAD_LINK_INVALID', async () => {
    const c = await setup()
    const row = await c.doneBackup()
    // an admin through team membership (not a sub2api admin)
    const member = await loginAs(c, { id: 7, email: 'lead@x.com', role: 'agent' })
    const setRole = (role: string) =>
      c.db.updateTable('teamMembers').set({ role }).where('userId', '=', member.userId).execute()
    await setRole('admin')
    const { url } = await c.linkFor(row.id, member)
    const ok = await c.app.request(url)
    expect(ok.status).toBe(200)
    await ok.arrayBuffer()

    await setRole('agent')
    await expectErrorPage(await c.app.request(url), 403, 'DOWNLOAD_LINK_INVALID')

    // disabled admins are not admins in office either
    await setRole('admin')
    expect((await c.app.request(url)).status).toBe(200)
    await c.db
      .updateTable('users')
      .set({ status: 'disabled' })
      .where('id', '=', member.userId)
      .execute()
    await expectErrorPage(await c.app.request(url), 403, 'DOWNLOAD_LINK_INVALID')
  })

  test('link for a running or failed backup → 409 BACKUP_NOT_READY; unknown id → 404', async () => {
    const c = await setup()
    const setStatus = (id: string, status: string) =>
      c.db.updateTable('backups').set({ status }).where('id', '=', id).execute()
    const queued = await j(await c.req(c.admin, 'POST', '/api/admin/backups', {}))
    for (const status of ['queued', 'running', 'failed']) {
      await setStatus(queued.id, status)
      const r = await c.req(c.admin, 'POST', `/api/admin/backups/${queued.id}/download-link`)
      expect(r.status, status).toBe(409)
      expect((await j(r)).error.code).toBe('BACKUP_NOT_READY')
      // a link signed anyway (e.g. before the status changed) does not download either
      const signed = await signBackupUrl(
        c.deps.env.APP_SECRET,
        queued.id,
        c.admin.userId,
        c.deps.now(),
      )
      await expectErrorPage(await c.app.request(signed.url), 409, 'BACKUP_NOT_READY')
    }
    const unknown = await c.req(c.admin, 'POST', `/api/admin/backups/${uuidv7()}/download-link`)
    expect(unknown.status).toBe(404)
    expect((await j(unknown)).error.code).toBe('BACKUP_NOT_FOUND')
    expect(await c.audits(queued.id)).toEqual([
      expect.objectContaining({ action: 'backup.create' }),
    ])

    // a deleted backup: its links stop working at once, and for good once the row is gone
    await setStatus(queued.id, 'failed')
    c.advance(1000)
    const row = await c.doneBackup()
    const { url } = await c.linkFor(row.id)
    expect((await c.req(c.admin, 'DELETE', `/api/admin/backups/${row.id}`)).status).toBe(202)
    await expectErrorPage(await c.app.request(url), 404, 'BACKUP_NOT_FOUND')
    await backupTick(c.deps)
    expect(
      await c.db.selectFrom('backups').select('id').where('id', '=', row.id).execute(),
    ).toEqual([])
    await expectErrorPage(await c.app.request(url), 404, 'BACKUP_NOT_FOUND')
  })

  test('missing first segment → 503 STORAGE_UNAVAILABLE; a later missing segment truncates the stream', async () => {
    const c = await setup()
    const row = await c.doneBackup(512)
    expect(row.segments).toBeGreaterThanOrEqual(3)
    const { url } = await c.linkFor(row.id)

    await c.storage.delete(segmentKey(row.id, 1))
    const r = await c.app.request(url)
    expect(r.status).toBe(200)
    await expect(r.arrayBuffer()).rejects.toThrow()
    expect(c.logs.some((l) => l.includes('backup segment missing during download'))).toBe(true)

    await c.storage.delete(segmentKey(row.id, 0))
    await expectErrorPage(await c.app.request(url), 503, 'STORAGE_UNAVAILABLE')
  })

  test('POST body with unknown keys → 400 VALIDATION_FAILED', async () => {
    const c = await setup()
    for (const body of [{ includeAttachments: false, extra: 1 }, { includeAttachments: 'yes' }]) {
      const r = await c.req(c.admin, 'POST', '/api/admin/backups', body)
      expect(r.status).toBe(400)
      expect((await j(r)).error.code).toBe('VALIDATION_FAILED')
    }
    expect(await c.db.selectFrom('backups').select('id').execute()).toEqual([])
  })
})
