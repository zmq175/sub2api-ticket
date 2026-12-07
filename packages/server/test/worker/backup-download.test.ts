import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'
import { createApp } from '../../src/app'
import { segmentKey } from '../../src/backup/job'
import { createD1Db } from '../../src/db/d1'
import { NODE_MAIL_CAPABILITIES } from '../../src/deps'
import { parseEnv } from '../../src/env'
import { createLogger } from '../../src/logging/logger'
import { createR2Store } from '../../src/storage/r2'
import { createFakeSub2api } from '../fake-sub2api'
import { countingD1 } from './counting-d1'

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

/** Global Constraints: every request path ≤ 40 D1 queries. */
const BUDGET = 40
/** The download: the link's user, its team role (sub2api admins skip it), the backup row. */
const DOWNLOAD_BUDGET = 3
/** Written through the binding directly (no storage-key check); outside every app key prefix. */
const SCRATCH = 'test/backup-download-copy'

function bytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n)
  let x = seed
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0
    out[i] = x >>> 24
  }
  return out
}

describe('backup download on D1 and R2', () => {
  test('a 3-segment backup downloads byte for byte with a known length (FixedLengthStream) in ≤ 3 queries', async () => {
    const sub2api = createFakeSub2api()
    const counted = countingD1(env.DB)
    const now = Date.now()
    const app = createApp({
      db: createD1Db(counted.db),
      dialect: 'd1',
      fetch: sub2api.fetch,
      env: parseEnv({
        SUB2API_BASE_URL: 'https://sub2api.test',
        PUBLIC_URL: 'https://tickets.test',
        APP_SECRET: 'x'.repeat(40),
        DB_DRIVER: 'd1',
      }),
      now: () => now,
      logger: createLogger('error'),
      storage: createR2Store(env.ATTACHMENTS),
      mailCapabilities: NODE_MAIL_CAPABILITIES,
      mail: {},
      clientIpSource: 'cf-connecting-ip',
    })
    sub2api.addUser({ token: 'tok-981', id: 981, email: 'admin981@x.com', role: 'admin' })
    const exchanged = await app.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'tok-981' }),
    })
    const { session, user } = await j(exchanged)
    const call = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const counting = async (run: () => Response | Promise<Response>, status: number) => {
      const before = counted.count()
      const r = await run()
      expect(r.status).toBe(status)
      const body = new Uint8Array(await r.arrayBuffer())
      return { r, body, queries: counted.count() - before }
    }

    // A finished 3-segment backup (segment contents are opaque to the download).
    const id = '01900000-0000-7000-8000-00000000b3d1'
    const segments = [bytes(70_001, 1), bytes(1, 2), bytes(300_000, 3)]
    const size = segments.reduce((n, s) => n + s.length, 0)
    for (const [i, s] of segments.entries()) {
      await env.ATTACHMENTS.put(segmentKey(id, i), s)
    }
    await env.DB.prepare(
      `INSERT INTO backups (id, status, trigger, include_attachments, created_by, created_at,
        app_version, state_json, segments, size_bytes, slice_rows, updated_at)
        VALUES (?, 'done', 'manual', 0, ?, ?, '0.0.0', 'null', 3, ?, 2000, ?)`,
    )
      .bind(id, user.id, now - 60_000, size, now)
      .run()

    const list = await counting(() => call('GET', '/api/admin/backups'), 200)
    expect(list.queries).toBeLessThanOrEqual(BUDGET)
    const link = await counting(() => call('POST', `/api/admin/backups/${id}/download-link`), 200)
    expect(link.queries).toBeLessThanOrEqual(BUDGET)
    const { url } = JSON.parse(new TextDecoder().decode(link.body))

    // Content-Length: workerd sends it only for a body of known length, i.e. a FixedLengthStream
    // (a hand-set header on a streamed body is dropped). The header of an in-process Response stays
    // null either way (also across a loopback binding), so the known length is checked where the
    // runtime enforces it: R2 accepts a stream only when its length is known, and stores exactly
    // that many bytes.
    const plain = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes(8, 4))
        c.close()
      },
    })
    await expect(env.ATTACHMENTS.put(SCRATCH, plain)).rejects.toThrow(/known length/)
    const before = counted.count()
    const streamed = await app.request(url)
    expect(streamed.status).toBe(200)
    expect(streamed.headers.get('content-type')).toBe('application/gzip')
    const copy = await env.ATTACHMENTS.put(SCRATCH, streamed.body)
    expect(counted.count() - before).toBeLessThanOrEqual(DOWNLOAD_BUDGET)
    expect(copy?.size).toBe(size)
    const stored = await env.ATTACHMENTS.get(SCRATCH)
    expect(new Uint8Array(await (stored as R2ObjectBody).arrayBuffer())).toEqual(
      new Uint8Array(await new Blob(segments).arrayBuffer()),
    )
    await env.ATTACHMENTS.delete(SCRATCH)

    const dl = await counting(() => app.request(url), 200)
    expect(dl.queries).toBeLessThanOrEqual(DOWNLOAD_BUDGET)
    expect(dl.r.headers.get('content-type')).toBe('application/gzip')
    expect(dl.r.headers.get('content-disposition')).toMatch(
      /^attachment; filename="sub2api-ticket-backup-\d{8}-\d{6}-01900000\.tar\.gz"$/,
    )
    expect(dl.r.headers.get('cache-control')).toBe('no-store')
    expect(dl.body.length).toBe(size)
    let at = 0
    for (const s of segments) {
      expect(dl.body.subarray(at, at + s.length)).toEqual(s)
      at += s.length
    }

    // an error is an HTML page within the same budget
    // Change the first signature character to one guaranteed to differ (a fixed replacement
    // would be a no-op whenever the signature already starts with it).
    const tampered = new URL(url, 'http://x')
    const sig = tampered.searchParams.get('sig') as string
    tampered.searchParams.set('sig', (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1))
    expect(tampered.searchParams.get('sig')).not.toBe(sig)
    const bad = await counting(() => app.request(`${tampered.pathname}${tampered.search}`), 403)
    expect(bad.queries).toBe(0)
    expect(new TextDecoder().decode(bad.body)).toContain('DOWNLOAD_LINK_INVALID')

    const created = await counting(() => call('POST', '/api/admin/backups', {}), 202)
    expect(created.queries).toBeLessThanOrEqual(BUDGET)
    const deleted = await counting(() => call('DELETE', `/api/admin/backups/${id}`), 202)
    expect(deleted.queries).toBeLessThanOrEqual(BUDGET)
    const gone = await counting(() => app.request(url), 404)
    expect(gone.queries).toBeLessThanOrEqual(DOWNLOAD_BUDGET)
    await env.DB.prepare('DELETE FROM backups').run()
    await env.ATTACHMENTS.delete(segments.map((_, i) => segmentKey(id, i)))
    expect((await env.ATTACHMENTS.list({ prefix: `backups/${id}/` })).objects).toEqual([])
  })
})
