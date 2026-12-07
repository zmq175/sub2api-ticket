import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import BetterSqlite3 from 'better-sqlite3'
import { afterAll, describe, expect, test, vi } from 'vitest'
import { parseEnv } from '../src/env'
import { exitOnSignals, SHUTDOWN_FORCE_EXIT_MS, startNodeServer } from '../src/runtime/node'
import { signUnsubscribe } from '../src/security/ticket-link'
import { migrationsDir } from './helpers'

const dir = mkdtempSync(join(tmpdir(), 'st-node-'))
const webDist = join(dir, 'web')
mkdirSync(join(webDist, 'assets'), { recursive: true })
writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>spa-shell</title>')
writeFileSync(join(webDist, 'assets', 'app.js'), 'console.log(1)')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function env(sqlitePath: string) {
  return {
    ...parseEnv({
      SUB2API_BASE_URL: 'https://sub2api.test',
      PUBLIC_URL: 'https://tickets.test',
      APP_SECRET: 'x'.repeat(32),
      DB_DRIVER: 'sqlite',
      SQLITE_PATH: sqlitePath,
      LOG_LEVEL: 'error',
    }),
    PORT: 0,
  }
}

describe('node runtime', () => {
  const dbPath = join(dir, 'tickets.db')

  test('serves healthz, static assets and SPA fallback with security headers', async () => {
    const s = await startNodeServer(env(dbPath), { webDist })
    try {
      const h = await fetch(`${s.url}/healthz`)
      expect(h.status).toBe(200)
      expect(h.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://sub2api.test',
      )

      for (const path of ['/', '/agent/t/1', '/t/42?x=1']) {
        const r = await fetch(`${s.url}${path}`)
        expect(r.status).toBe(200)
        expect(r.headers.get('content-type')).toContain('text/html')
        expect(await r.text()).toContain('spa-shell')
        expect(r.headers.get('content-security-policy')).toContain(
          'frame-ancestors https://sub2api.test',
        )
        expect(r.headers.get('referrer-policy')).toBe('no-referrer')
        expect(r.headers.get('x-content-type-options')).toBe('nosniff')
      }

      const js = await fetch(`${s.url}/assets/app.js`)
      expect(js.status).toBe(200)
      expect(js.headers.get('content-type')).toContain('javascript')
      expect(js.headers.get('x-content-type-options')).toBe('nosniff')
    } finally {
      await s.close()
    }
  })

  test('GET /unsubscribe is the SPA shell; one-click POST /unsubscribe is the app', async () => {
    const s = await startNodeServer(env(dbPath), { webDist })
    try {
      // valid token for a user that does not exist: accepted, nothing written
      const t = await signUnsubscribe(
        'x'.repeat(32),
        '0190b000-0000-7000-8000-0000000000ee',
        'replies',
      )
      const g = await fetch(`${s.url}/unsubscribe?t=${t}`)
      expect(g.status).toBe(200)
      expect(await g.text()).toContain('spa-shell')
      const p = await fetch(`${s.url}/unsubscribe?t=${t}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      })
      expect(p.status).toBe(200)
      expect(p.headers.get('content-type')).toContain('text/plain')
      expect(p.headers.get('x-content-type-options')).toBe('nosniff')
    } finally {
      await s.close()
    }
  })

  test('unsubscribe rate limit keys on the socket: spoofed IP headers do not reset it', async () => {
    // own database: other tests here also POST from 127.0.0.1 within the same minute
    const s = await startNodeServer(env(join(dir, 'ratelimit.db')), { webDist })
    try {
      const send = (i: number) =>
        fetch(`${s.url}/unsubscribe?t=bad`, {
          method: 'POST',
          headers: {
            'cf-connecting-ip': `1.0.0.${i}`,
            'x-real-ip': `2.0.0.${i}`,
            'x-forwarded-for': `3.0.0.${i}`,
          },
        })
      for (let i = 0; i < 30; i++) expect((await send(i)).status).toBe(403)
      expect((await send(99)).status).toBe(429)
    } finally {
      await s.close()
    }
  })

  test('unknown /api path stays JSON 404, never the SPA shell', async () => {
    const s = await startNodeServer(env(dbPath), { webDist })
    try {
      const r = await fetch(`${s.url}/api/nope`)
      expect(r.status).toBe(404)
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND')
    } finally {
      await s.close()
    }
  })

  test('oversized unauthenticated body → 413 before buffering it all', async () => {
    const s = await startNodeServer(env(dbPath), { webDist })
    try {
      const r = await fetch(`${s.url}/api/auth/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'x'.repeat(1024 * 1024) }),
      })
      expect(r.status).toBe(413)
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('PAYLOAD_TOO_LARGE')
    } finally {
      await s.close()
    }
  })

  test('missing index.html under WEB_DIST fails fast with a clear message', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'st-noweb-'))
    const p = join(dir, 'noweb.db')
    try {
      await expect(startNodeServer(env(p), { webDist: empty })).rejects.toThrow(
        /index\.html not found.*WEB_DIST/,
      )
      expect(existsSync(p)).toBe(false) // nothing was opened or migrated
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  test('creates the SQLite parent directory when it does not exist', async () => {
    const nested = join(dir, 'fresh', 'nested', 'tickets.db')
    const s = await startNodeServer(env(nested), { webDist })
    try {
      expect(existsSync(nested)).toBe(true)
      expect((await fetch(`${s.url}/healthz`)).status).toBe(200)
    } finally {
      await s.close()
    }
  })

  test('second start does not re-run migrations', async () => {
    const count = () => {
      const raw = new BetterSqlite3(dbPath, { readonly: true })
      try {
        return raw.prepare('SELECT count(*) AS n FROM d1_migrations').get() as { n: number }
      } finally {
        raw.close()
      }
    }
    const expected = readdirSync(migrationsDir('sqlite')).filter((f) => f.endsWith('.sql')).length
    const a = await startNodeServer(env(dbPath), { webDist })
    await a.close()
    expect(count().n).toBe(expected)
    const b = await startNodeServer(env(dbPath), { webDist })
    await b.close()
    expect(count().n).toBe(expected)
  })

  test('close stops accepting connections', async () => {
    const s = await startNodeServer(env(dbPath), { webDist })
    await s.close()
    await expect(fetch(`${s.url}/healthz`)).rejects.toThrow()
  })

  test('runs scheduled jobs from SCHEDULER_INTERVAL_MS (purging old orphans) and stops on close', async () => {
    const p = join(dir, 'sched.db')
    const seed = new BetterSqlite3(p)
    const old = Date.now() - 49 * 3600 * 1000
    const insert = (id: string, tag: string) => {
      seed
        .prepare(
          'INSERT INTO attachments (id, uploader_id, storage_key, mime, size, created_at) VALUES (?,?,?,?,?,?)',
        )
        .run(id, 'u1', `att/2026/01/${tag}`, 'image/png', 1, old)
    }
    const s0 = await startNodeServer(env(p), { webDist })
    await s0.close()
    seed
      .prepare(
        "INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, created_at, updated_at) VALUES ('u1',1,'u@x.com','u','user','active',1,1)",
      )
      .run()
    const count = () =>
      (seed.prepare('SELECT count(*) AS n FROM attachments').get() as { n: number }).n
    insert('a1', '00000000-0000-0000-0000-000000000001')
    insert('a2', '00000000-0000-0000-0000-000000000002')
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] })
    try {
      // A non-default interval counts ticks as minutes: the first tick (minute 0) runs every job,
      // including the 15-minute purge, independent of the wall clock.
      const s = await startNodeServer({ ...env(p), SCHEDULER_INTERVAL_MS: 1000 }, { webDist })
      await vi.advanceTimersByTimeAsync(1000)
      await vi.waitFor(() => expect(count()).toBe(0), { interval: 20, timeout: 5000 })
      await s.close()
      insert('a3', '00000000-0000-0000-0000-000000000003')
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(count()).toBe(1) // scheduler stopped with the server
    } finally {
      vi.useRealTimers()
      seed.close()
    }
  })
})

describe('node runtime shutdown', () => {
  test('SIGTERM exits within 10 s even if close hangs', async () => {
    vi.useFakeTimers()
    try {
      const signals = new EventEmitter()
      const exit = vi.fn()
      const proc = {
        once: (sig: string, fn: () => void) => signals.once(sig, fn),
        exit,
      } as unknown as Pick<NodeJS.Process, 'once' | 'exit'>
      exitOnSignals({ close: () => new Promise<void>(() => {}) }, proc)
      signals.emit('SIGTERM')
      await vi.advanceTimersByTimeAsync(SHUTDOWN_FORCE_EXIT_MS - 1)
      expect(exit).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(exit).toHaveBeenCalledWith(1)
      expect(SHUTDOWN_FORCE_EXIT_MS).toBe(10_000)
    } finally {
      vi.useRealTimers()
    }
  })

  test('SIGTERM with a close that finishes exits 0', async () => {
    const signals = new EventEmitter()
    const exit = vi.fn()
    const proc = {
      once: (sig: string, fn: () => void) => signals.once(sig, fn),
      exit,
    } as unknown as Pick<NodeJS.Process, 'once' | 'exit'>
    exitOnSignals({ close: async () => {} }, proc)
    signals.emit('SIGINT')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
  })
})
