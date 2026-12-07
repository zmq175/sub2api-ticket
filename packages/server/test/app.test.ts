import type { Hono } from 'hono'
import { afterAll, describe, expect, test } from 'vitest'
import { createApp } from '../src/app'
import { AppError } from '../src/errors'
import { closeAll, createTestContext, dialectsUnderTest } from './helpers'

afterAll(closeAll)

describe.each(dialectsUnderTest())('app (%s)', (d) => {
  test('healthz + security headers', async () => {
    const { app } = await createTestContext({ dialect: d })
    const res = await app.request('/healthz')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, db: true, storage: true, email: 'disabled' })
    expect(res.headers.get('content-security-policy')).toContain(
      'frame-ancestors https://sub2api.test',
    )
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  test('healthz 503 when db fails', async () => {
    const { deps } = await createTestContext({ dialect: d })
    const broken = {
      ...deps,
      db: await (async () => {
        const { freshDb } = await import('./helpers')
        const x = await freshDb(d)
        await x.destroy()
        return x
      })(),
    }
    const res = await createApp(broken).request('/healthz')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, db: false, storage: true, email: 'failing' })
  })

  test('healthz 503 when storage check fails (db still reported)', async () => {
    const { deps, logs } = await createTestContext({ dialect: d })
    const storage = {
      ...deps.storage,
      check: async () => {
        throw new Error('disk gone')
      },
    }
    const res = await createApp({ ...deps, storage }).request('/healthz')
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, db: true, storage: false, email: 'disabled' })
    expect(logs.join('\n')).toContain('healthz storage check failed')
  })

  test('route-set csp is not overwritten', async () => {
    const { deps } = await createTestContext({ dialect: d })
    const app = createApp(deps, (api: Hono) => {
      api.get('/own-csp', (c) =>
        c.body('x', 200, { 'Content-Security-Policy': "default-src 'none'" }),
      )
    })
    const own = await app.request('/api/own-csp')
    expect(own.headers.get('content-security-policy')).toBe("default-src 'none'")
    expect(own.headers.get('x-content-type-options')).toBe('nosniff')
    expect(own.headers.get('referrer-policy')).toBe('no-referrer')
    const other = await app.request('/healthz')
    expect(other.headers.get('content-security-policy')).toContain('frame-ancestors')
  })

  test('unknown api route is 404 NOT_FOUND', async () => {
    const { app } = await createTestContext({ dialect: d })
    const res = await app.request('/api/nope')
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
  })

  test('error handler maps AppError, validation, unknown', async () => {
    const { deps, logs } = await createTestContext({ dialect: d })
    const app = createApp(deps, (api: Hono) => {
      api.get('/app-error', () => {
        throw new AppError(403, 'FORBIDDEN', 'nope')
      })
      api.get('/boom', () => {
        throw new Error('secret stack detail')
      })
      api.post('/bad', async (c) => {
        const { z } = await import('zod')
        z.object({ a: z.string() }).parse(await c.req.json())
        return c.json({})
      })
    })
    const a = await app.request('/api/app-error')
    expect(a.status).toBe(403)
    expect(await a.json()).toEqual({ error: { code: 'FORBIDDEN', message: 'nope' } })

    const b = await app.request('/api/boom')
    expect(b.status).toBe(500)
    const bj = await b.json()
    expect(bj).toEqual({ error: { code: 'INTERNAL', message: 'Internal server error' } })
    expect(logs.join('\n')).toContain('secret stack detail')

    const c = await app.request('/api/bad', { method: 'POST', body: '{"a":1}' })
    expect(c.status).toBe(400)
    expect(await c.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } })

    const e = await app.request('/api/bad', { method: 'POST', body: 'not json' })
    expect(e.status).toBe(400)
  })
})
