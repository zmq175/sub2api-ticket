import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'
import { createApp } from '../../src/app'
import { createD1Db } from '../../src/db/d1'
import { NODE_MAIL_CAPABILITIES } from '../../src/deps'
import { parseEnv } from '../../src/env'
import { uuidv7 } from '../../src/ids'
import { createLogger } from '../../src/logging/logger'
import { createMemoryStore } from '../../src/storage/memory'
import { createFakeSub2api } from '../fake-sub2api'
import { countingD1 } from './counting-d1'

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const BUDGET = 40

describe('requester context on D1', () => {
  test('restricted agent lookup stays within the query budget (auth included)', async () => {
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
    const login = async (id: number, email: string, role = 'user') => {
      sub2api.addUser({ token: `tok-${id}`, id, email, role })
      const r = await app.request('/api/auth/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: `tok-${id}` }),
      })
      return (await j(r)) as { session: string; user: { id: string } }
    }
    const call = (session: string, method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })

    const admin = await login(971, 'admin971@x.com', 'admin')
    expect(
      (await call(admin.session, 'POST', '/api/admin/team', { sub2apiUserId: 972, role: 'agent' }))
        .status,
    ).toBe(201)
    const agent = await login(972, 'agent972@x.com')
    const requester = await login(973, 'user973@x.com')
    // Worst case: an agent (role lookup) under the restricted scope (settings read).
    for (const [path, body] of [
      ['/api/admin/settings/workspace', { agentVisibility: 'assigned_and_unassigned' }],
      ['/api/admin/settings/user-context', { enabled: true, apiKey: 'adm-key-973' }],
    ] as const) {
      expect((await call(admin.session, 'PUT', path, body)).status).toBe(200)
    }
    sub2api.setAdminKey('adm-key-973')
    sub2api.addAdminUser({ id: 973, balance: 3, allowedGroups: [1] })
    sub2api.addGroup({ id: 1, name: 'Default' })

    const now = Date.now()
    const seed = createD1Db(env.DB)
    const categoryId = uuidv7()
    await seed
      .insertInto('categories')
      .values({
        id: categoryId,
        nameZh: '上下文',
        nameEn: 'Context',
        descriptionZh: null,
        descriptionEn: null,
        createdAt: now,
        updatedAt: now,
      })
      .execute()
    await seed
      .insertInto('tickets')
      .values({
        id: uuidv7(),
        number: 970_001,
        requesterId: requester.user.id,
        subject: 'Context',
        categoryId,
        priority: 'normal',
        status: 'open',
        assigneeId: null,
        contextJson: null,
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        firstResponseAt: null,
        resolvedAt: null,
        closedAt: null,
        lastUserReplyAt: now,
        lastAgentReplyAt: null,
        firstResponseDueAt: null,
        resolveDueAt: null,
        statusChangedAt: now,
      })
      .execute()

    const before = counted.count()
    const r = await call(agent.session, 'GET', '/api/agent/tickets/970001/requester-context')
    expect(r.status).toBe(200)
    expect((await j(r)).fields.map((f: { key: string }) => f.key)).toContain('balance')
    const n = counted.count() - before
    expect(n).toBeLessThanOrEqual(BUDGET)
    expect(n).toBe(6)
  })
})
