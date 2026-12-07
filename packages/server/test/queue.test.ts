import { SLA_RISK_WINDOW_MS } from '@sub2api-ticket/shared'
import { afterAll, describe, expect, test } from 'vitest'
import { uuidv7 } from '../src/ids'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const MIN = 60_000

describe.each(dialectsUnderTest())('agent queue (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const user2 = await loginAs(c, { id: 11, email: 'v@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const categoryId = await seedCategory(c)
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const create = async (s = user, extra: Record<string, unknown> = {}) => {
      const r = await req(s, 'POST', '/api/tickets', {
        subject: 'Help',
        categoryId,
        body: 'first',
        ...extra,
      })
      expect(r.status).toBe(201)
      c.advance(1000)
      return (await j(r)) as { id: string; number: number; createdAt: number }
    }
    const set = (id: string, cols: Record<string, unknown>) =>
      c.db.updateTable('tickets').set(cols).where('id', '=', id).execute()
    const list = async (qs = '') => {
      const r = await req(agent, 'GET', `/api/agent/tickets${qs}`)
      expect(r.status).toBe(200)
      return await j(r)
    }
    const nums = (r: { items: { number: number }[] }) => r.items.map((i) => i.number).sort()
    const tag = async (ticketId: string, name: string) => {
      const lower = name.toLowerCase()
      let t = await c.db
        .selectFrom('tags')
        .select('id')
        .where('nameLower', '=', lower)
        .executeTakeFirst()
      if (!t) {
        t = { id: uuidv7() }
        await c.db
          .insertInto('tags')
          .values({ id: t.id, name, nameLower: lower, createdAt: c.deps.now() })
          .execute()
      }
      await c.db.insertInto('ticketTags').values({ ticketId, tagId: t.id }).execute()
    }
    return { ...c, user, user2, agent, categoryId, req, create, set, list, nums, tag }
  }

  test('sla_risk view lists due-within-60-min and overdue, excludes paused and resolved', async () => {
    const c = await setup()
    type T = { id: string; number: number }
    const ids: T[] = []
    // two requesters: one user may open at most 5 tickets an hour
    for (let i = 0; i < 8; i++) ids.push(await c.create(i % 2 ? c.user2 : c.user))
    const now = c.deps.now()
    const [edge, overdue, metFirst, paused, resolved, noSla, later, resolveSoon] = ids as [
      T,
      T,
      T,
      T,
      T,
      T,
      T,
      T,
    ]
    const due = { firstResponseDueAt: null, resolveDueAt: null }
    // due exactly at the end of the risk window
    await c.set(edge.id, { ...due, firstResponseDueAt: now + SLA_RISK_WINDOW_MS })
    // first response overdue
    await c.set(overdue.id, {
      ...due,
      firstResponseDueAt: now - 1,
      resolveDueAt: now + 9 * MIN * 60,
    })
    // first response given: its passed deadline no longer counts, resolution is far away
    await c.set(metFirst.id, {
      status: 'in_progress',
      firstResponseAt: now - 10 * MIN,
      firstResponseDueAt: now - MIN,
      resolveDueAt: now + 2 * 60 * MIN,
    })
    // waiting for the user: paused even though overdue
    await c.set(paused.id, { ...due, status: 'waiting_user', resolveDueAt: now - 1 })
    await c.set(resolved.id, {
      ...due,
      status: 'resolved',
      resolvedAt: now,
      resolveDueAt: now - 1,
    })
    await c.set(noSla.id, due)
    await c.set(later.id, { ...due, firstResponseDueAt: now + SLA_RISK_WINDOW_MS + 1 })
    await c.set(resolveSoon.id, {
      status: 'in_progress',
      firstResponseAt: now - MIN,
      firstResponseDueAt: now + 10 * MIN,
      resolveDueAt: now + 30 * MIN,
    })

    const risk = await c.list('?view=sla_risk')
    expect(c.nums(risk)).toEqual([edge.number, overdue.number, resolveSoon.number].sort())
    const states = Object.fromEntries(
      risk.items.map((i: { number: number; sla: { state: string } }) => [i.number, i.sla.state]),
    )
    expect(states).toEqual({
      [edge.number]: 'at_risk',
      [overdue.number]: 'breached',
      [resolveSoon.number]: 'at_risk',
    })
    expect(risk.total).toBe(3)
    expect(risk.counts).toEqual({ unassigned: 7, mine: 0, waiting: 1, sla_risk: 3, all: 8 })
    // counts ignore the view and other filters
    expect((await c.list('?view=mine&priority=urgent')).counts.sla_risk).toBe(3)
  })

  test('tag filter, created range filter, body search', async () => {
    const c = await setup()
    const t1 = await c.create(c.user, { body: 'the invoice ZEBRA42 failed' })
    const t2 = await c.create(c.user, { body: 'progress is 100%_done' })
    const t3 = await c.create(c.user2, { body: 'axb' })
    const t4 = await c.create(c.user2, { body: 'a_b' })
    await c.tag(t1.id, 'Billing')
    await c.tag(t3.id, 'Billing')
    await c.tag(t3.id, 'API')

    // tags match by name, case-insensitively
    expect(c.nums(await c.list('?tag=billing'))).toEqual([t1.number, t3.number])
    expect(c.nums(await c.list('?tag=%20BILLING%20'))).toEqual([t1.number, t3.number])
    expect(c.nums(await c.list('?tag=api'))).toEqual([t3.number])
    expect(c.nums(await c.list('?tag=nope'))).toEqual([])
    expect(c.nums(await c.list('?tag='))).toHaveLength(4)

    // created range, both ends inclusive
    expect(c.nums(await c.list(`?createdFrom=${t2.createdAt}`))).toEqual([
      t2.number,
      t3.number,
      t4.number,
    ])
    expect(c.nums(await c.list(`?createdTo=${t2.createdAt}`))).toEqual([t1.number, t2.number])
    expect(
      c.nums(await c.list(`?createdFrom=${t2.createdAt}&createdTo=${t3.createdAt}&tag=billing`)),
    ).toEqual([t3.number])
    expect((await c.req(c.agent, 'GET', '/api/agent/tickets?createdFrom=-1')).status).toBe(400)

    // body search: the opening message, a later public reply and an internal note
    expect(c.nums(await c.list('?q=zebra42'))).toEqual([t1.number])
    await c.req(c.agent, 'POST', `/api/tickets/${t2.number}/messages`, { body: 'Giraffe here' })
    await c.req(c.agent, 'POST', `/api/tickets/${t4.number}/messages`, {
      body: 'okapi note',
      kind: 'internal',
    })
    expect(c.nums(await c.list('?q=GIRAFFE'))).toEqual([t2.number])
    expect(c.nums(await c.list('?q=okapi'))).toEqual([t4.number])
    // % and _ are literals
    expect(c.nums(await c.list(`?q=${encodeURIComponent('0%_d')}`))).toEqual([t2.number])
    expect(c.nums(await c.list(`?q=${encodeURIComponent('a_b')}`))).toEqual([t4.number])
    expect(c.nums(await c.list(`?q=${encodeURIComponent('%')}`))).toEqual([t2.number])
    // subject and email still match
    expect(c.nums(await c.list('?q=v%40x.com'))).toEqual([t3.number, t4.number])
  })

  test('queue items carry sla.state and tags', async () => {
    const c = await setup()
    const t1 = await c.create()
    const t2 = await c.create()
    await c.tag(t1.id, 'zeta')
    await c.tag(t1.id, 'Alpha')
    const r = await c.list()
    const byNum = new Map(
      r.items.map((i: { number: number; sla: unknown; tags: string[] }) => [i.number, i]),
    )
    expect(byNum.get(t1.number)).toMatchObject({ tags: ['Alpha', 'zeta'], sla: { state: 'ok' } })
    expect(byNum.get(t2.number)).toMatchObject({ tags: [], sla: { state: 'ok' } })
    // the staff detail carries them too; the requester's view does not
    const detail = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t1.number}`))
    expect(detail.ticket.tags).toEqual(['Alpha', 'zeta'])
    const mine = await j(await c.req(c.user, 'GET', `/api/tickets/${t1.number}`))
    expect(mine.ticket).not.toHaveProperty('tags')
    expect(mine.ticket).not.toHaveProperty('sla')
  })

  test('agent detail includes requester summary with ticket and open counts, and parsed context', async () => {
    const c = await setup()
    const context = { apiKeyName: 'prod', model: 'gpt-x', occurredAt: 1_699_999_000_000 }
    const t1 = await c.create(c.user, { context })
    const t2 = await c.create(c.user)
    await c.create(c.user)
    await c.create(c.user2)
    expect((await c.req(c.user, 'POST', `/api/tickets/${t2.number}/close`)).status).toBe(200)

    const d1 = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t1.number}`))
    expect(d1.ticket.requester).toEqual({
      id: c.user.userId,
      sub2apiUserId: 10,
      email: 'u@x.com',
      username: 'u',
      ticketCount: 3,
      openCount: 2,
    })
    expect(d1.ticket.context).toEqual(context)
    // the requester's own view keeps the plain requester block
    const own = await j(await c.req(c.user, 'GET', `/api/tickets/${t1.number}`))
    expect(own.ticket.requester).toEqual({ id: c.user.userId, email: 'u@x.com', username: 'u' })
  })
})
