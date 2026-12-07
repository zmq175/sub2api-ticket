import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'
import { createApp } from '../../src/app'
import { createD1Db } from '../../src/db/d1'
import { NODE_MAIL_CAPABILITIES } from '../../src/deps'
import { parseEnv } from '../../src/env'
import { createLogger } from '../../src/logging/logger'
import { createMemoryStore } from '../../src/storage/memory'
import { makePng } from '../attachment-fixtures'
import { createFakeSub2api } from '../fake-sub2api'
import { countingD1 } from './counting-d1'

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe('workspace settings on D1', () => {
  test('migration 0005 is applied; public site and logo stay within the D1 budget', async () => {
    await env.DB.prepare('SELECT count(*) AS n FROM ticket_presence').first()
    const sub2api = createFakeSub2api()
    const counted = countingD1(env.DB)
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
      now: () => Date.now(),
      logger: createLogger('error'),
      storage: createMemoryStore(),
      mailCapabilities: NODE_MAIL_CAPABILITIES,
      mail: {},
      clientIpSource: 'cf-connecting-ip',
    })
    sub2api.addUser({ token: 'tok-901', id: 901, email: 'admin901@x.com', role: 'admin' })
    const ex = await app.request('/api/auth/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'tok-901' }),
    })
    const session = (await j(ex)).session as string
    const call = (method: string, path: string, body?: unknown, type = 'application/json') =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${session}`, 'content-type': type },
        body: body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
      })

    expect(
      (
        await call('PUT', '/api/admin/settings/general', {
          siteName: 'Edge Desk',
          primaryColor: '#0f766e',
          defaultLocale: 'en',
          timezone: 'Europe/Berlin',
          openInSiteUrl: '',
        })
      ).status,
    ).toBe(200)
    expect(
      (await call('PUT', '/api/admin/settings/general/logo', makePng(), 'image/png')).status,
    ).toBe(200)
    const limits = await call('PUT', '/api/admin/settings/limits', {
      ticketsPerHour: 5,
      maxOpenTickets: 10,
      repliesPerHour: 60,
      uploadsPerDay: 300,
      turnstile: { enabled: true, siteKey: 'site-key', secretKey: 'secret' },
    })
    expect(limits.status).toBe(200)
    expect((await j(await call('GET', '/api/admin/settings/limits'))).turnstile.secretKeySet).toBe(
      true,
    )

    const before = counted.count()
    const site = await app.request('/api/public/site')
    expect(site.status).toBe(200)
    expect(await j(site)).toMatchObject({
      siteName: 'Edge Desk',
      openInSiteUrl: 'https://sub2api.test',
      primaryColor: '#0f766e',
      turnstileSiteKey: 'site-key',
    })
    // one settings read: general, notifications and limits together (nothing decrypted)
    expect(counted.count() - before).toBe(1)

    const mid = counted.count()
    const logo = await app.request('/api/public/logo')
    expect(logo.status).toBe(200)
    expect(new Uint8Array(await logo.arrayBuffer())).toEqual(makePng())
    expect(counted.count() - mid).toBe(1)
  })
})
