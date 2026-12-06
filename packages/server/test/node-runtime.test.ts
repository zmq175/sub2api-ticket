import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import BetterSqlite3 from 'better-sqlite3'
import { afterAll, describe, expect, test } from 'vitest'
import { parseEnv } from '../src/env'
import { startNodeServer } from '../src/runtime/node'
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
})
