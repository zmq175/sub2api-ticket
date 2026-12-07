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

/** Per-page budget for the agent queue (plan Task 4). */
const QUEUE_BUDGET = 10
const PAGE = 50

describe('agent queue on D1', () => {
  test('a full page with tags, SLA and requester summaries stays within the query budget', async () => {
    const sub2api = createFakeSub2api()
    const counted = countingD1(env.DB)
    const now = Date.parse('2026-12-07T10:00:00Z')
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
    const requesters = await Promise.all(
      [973, 974, 975, 976, 977].map((id) => login(id, `user${id}@x.com`)),
    )
    // The restricted scope makes the queue read the workspace settings too (worst case).
    expect(
      (
        await call(admin.session, 'PUT', '/api/admin/settings/workspace', {
          agentVisibility: 'assigned_and_unassigned',
        })
      ).status,
    ).toBe(200)

    // Seed directly (uncounted): 50 tickets, each with an opening message and two tags.
    const seed = createD1Db(env.DB)
    const categoryId = uuidv7()
    await seed
      .insertInto('categories')
      .values({
        id: categoryId,
        nameZh: '队列',
        nameEn: 'Queue',
        descriptionZh: null,
        descriptionEn: null,
        createdAt: now,
        updatedAt: now,
      })
      .execute()
    const tagIds = [uuidv7(), uuidv7()]
    for (const [i, id] of tagIds.entries()) {
      await seed
        .insertInto('tags')
        .values({ id, name: `QueueLoad${i}`, nameLower: `queueload${i}`, createdAt: now })
        .execute()
    }
    for (let i = 0; i < PAGE; i++) {
      const id = uuidv7()
      const requester = requesters[i % requesters.length] as { user: { id: string } }
      await seed
        .insertInto('tickets')
        .values({
          id,
          number: 970_000 + i,
          requesterId: requester.user.id,
          subject: `Load ${i}`,
          categoryId,
          priority: 'urgent',
          status: 'open',
          assigneeId: i % 2 === 0 ? agent.user.id : null,
          contextJson: null,
          createdAt: now - i,
          updatedAt: now,
          lastActivityAt: now - 1_000_000 - i,
          firstResponseAt: null,
          resolvedAt: null,
          closedAt: null,
          lastUserReplyAt: now,
          lastAgentReplyAt: null,
          firstResponseDueAt: now + 30 * 60_000,
          resolveDueAt: now + 8 * 3_600_000,
          statusChangedAt: now,
        })
        .execute()
      await seed
        .insertInto('messages')
        .values({
          id: uuidv7(),
          ticketId: id,
          authorId: requester.user.id,
          kind: 'public',
          body: `queue-needle ${i}`,
          eventJson: null,
          createdAt: now,
        })
        .execute()
      for (const tagId of tagIds) {
        await seed.insertInto('ticketTags').values({ ticketId: id, tagId }).execute()
      }
    }

    const counting = async (qs: string) => {
      const before = counted.count()
      const r = await call(agent.session, 'GET', `/api/agent/tickets${qs}`)
      expect(r.status).toBe(200)
      return { n: counted.count() - before, body: await j(r) }
    }
    const plain = await counting(`?pageSize=${PAGE}`)
    expect(plain.body.items).toHaveLength(PAGE)
    expect(plain.body.items[0]).toMatchObject({
      tags: ['QueueLoad0', 'QueueLoad1'],
      sla: { state: 'at_risk' },
      requester: { ticketCount: 10, openCount: 10 },
    })
    expect(plain.n).toBeLessThanOrEqual(QUEUE_BUDGET)

    const filtered = await counting(
      `?pageSize=${PAGE}&view=sla_risk&tag=queueload1&q=queue-needle&createdFrom=${now - PAGE}`,
    )
    expect(filtered.body.items).toHaveLength(PAGE)
    expect(filtered.body.total).toBe(PAGE)
    expect(filtered.n).toBeLessThanOrEqual(QUEUE_BUDGET)
  })
})
