import { env } from 'cloudflare:workers'
import { MAX_BULK } from '@sub2api-ticket/shared'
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

describe('bulk actions on D1', () => {
  test('20 tickets: assign and add tags within the query budget (auth included)', async () => {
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

    const admin = await login(981, 'admin981@x.com', 'admin')
    for (const id of [982, 983]) {
      expect(
        (await call(admin.session, 'POST', '/api/admin/team', { sub2apiUserId: id, role: 'agent' }))
          .status,
      ).toBe(201)
    }
    const agent = await login(982, 'agent982@x.com')
    const assignee = await login(983, 'agent983@x.com')
    const requesters = await Promise.all(
      [984, 985, 986, 987].map((id) => login(id, `user${id}@x.com`)),
    )
    // Worst case: an agent (role lookup) under the restricted scope (settings read) with email
    // on (notification recipients and preferences are read).
    expect(
      (
        await call(admin.session, 'PUT', '/api/admin/settings/workspace', {
          agentVisibility: 'assigned_and_unassigned',
        })
      ).status,
    ).toBe(200)

    // Seed directly (uncounted).
    const seed = createD1Db(env.DB)
    await seed
      .insertInto('settings')
      .values({
        key: 'email',
        valueJson: JSON.stringify({
          enabled: true,
          provider: 'smtp',
          fromName: 'Support',
          fromAddress: 'support@x.com',
          replyTo: '',
          smtp: {
            host: 'smtp.x.com',
            port: 465,
            secure: 'tls',
            username: '',
            passwordSealed: null,
          },
          resendApiKeySealed: null,
        }),
        updatedAt: now,
      })
      .onConflict((oc) => oc.column('key').doNothing())
      .execute()
    const categoryId = uuidv7()
    await seed
      .insertInto('categories')
      .values({
        id: categoryId,
        nameZh: '批量',
        nameEn: 'Bulk',
        descriptionZh: null,
        descriptionEn: null,
        createdAt: now,
        updatedAt: now,
      })
      .execute()
    await seed
      .insertInto('tags')
      .values({ id: uuidv7(), name: 'BulkKnown', nameLower: 'bulkknown', createdAt: now })
      .execute()
    const numbers: number[] = []
    const ids: string[] = []
    for (let i = 0; i < MAX_BULK; i++) {
      const id = uuidv7()
      const requester = requesters[i % requesters.length] as { user: { id: string } }
      numbers.push(980_000 + i)
      ids.push(id)
      await seed
        .insertInto('tickets')
        .values({
          id,
          number: 980_000 + i,
          requesterId: requester.user.id,
          subject: `Bulk ${i}`,
          categoryId,
          priority: 'normal',
          status: i % 2 === 0 ? 'in_progress' : 'open',
          assigneeId: i % 2 === 0 ? agent.user.id : null,
          contextJson: null,
          createdAt: now - 1000,
          updatedAt: now - 1000,
          lastActivityAt: now - 1000,
          firstResponseAt: null,
          resolvedAt: null,
          closedAt: null,
          lastUserReplyAt: now - 1000,
          lastAgentReplyAt: null,
          firstResponseDueAt: now + 3_600_000,
          resolveDueAt: now + 8 * 3_600_000,
          statusChangedAt: now - 1000,
        })
        .execute()
    }

    const before = counted.count()
    const r = await call(agent.session, 'POST', '/api/agent/tickets/bulk', {
      numbers,
      action: { assigneeId: assignee.user.id, addTags: ['bulkknown', 'BulkNew'] },
    })
    const n = counted.count() - before
    expect(r.status).toBe(200)
    expect((await j(r)).results).toEqual(numbers.map((number) => ({ number, ok: true })))
    expect(n).toBeLessThanOrEqual(BUDGET)

    const rows = await seed
      .selectFrom('tickets')
      .select('assigneeId')
      .where('id', 'in', ids)
      .execute()
    expect(rows.every((x) => x.assigneeId === assignee.user.id)).toBe(true)
    const tags = await seed
      .selectFrom('ticketTags')
      .innerJoin('tags', 'tags.id', 'ticketTags.tagId')
      .select('tags.name')
      .where('ticketTags.ticketId', 'in', ids)
      .execute()
    expect(tags).toHaveLength(2 * MAX_BULK)
    expect(new Set(tags.map((t) => t.name))).toEqual(new Set(['BulkKnown', 'BulkNew']))
    const assigned = await seed
      .selectFrom('notificationEvents')
      .select('recipientId')
      .where('ticketId', 'in', ids)
      .where('kind', '=', 'ticket_assigned')
      .execute()
    expect(assigned).toHaveLength(MAX_BULK)
  })
})
