import { afterAll, describe, expect, test } from 'vitest'
import { assertVisible, isVisible, visibleTo } from '../src/domain/visibility'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const RESTRICTED = { agentVisibility: 'assigned_and_unassigned' } as const
const ALL = { agentVisibility: 'all' } as const

describe('visibility rules', () => {
  test('only agents under the restricted setting are filtered', () => {
    expect(visibleTo({ userId: 'a', role: 'agent' }, ALL)).toBeNull()
    expect(visibleTo({ userId: 'a', role: 'admin' }, RESTRICTED)).toBeNull()
    expect(visibleTo({ userId: 'a', role: 'user' }, RESTRICTED)).toBeNull()
    expect(visibleTo({ userId: 'a', role: 'agent' }, RESTRICTED)).toEqual(expect.any(Function))
    const agentA = { userId: 'a', role: 'agent' } as const
    expect(isVisible(agentA, RESTRICTED, { assigneeId: 'a' })).toBe(true)
    expect(isVisible(agentA, RESTRICTED, { assigneeId: null })).toBe(true)
    expect(isVisible(agentA, RESTRICTED, { assigneeId: 'b' })).toBe(false)
    expect(isVisible(agentA, ALL, { assigneeId: 'b' })).toBe(true)
    expect(isVisible({ userId: 'a', role: 'admin' }, RESTRICTED, { assigneeId: 'b' })).toBe(true)
  })
})

describe.each(dialectsUnderTest())('agent visibility scope (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agentA = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const agentB = await loginAs(c, { id: 13, email: 'b@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
    const categoryId = await seedCategory(c)
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const create = async (s: { session: string }, subject: string, body: string) => {
      const r = await req(s, 'POST', '/api/tickets', { subject, categoryId, body })
      expect(r.status).toBe(201)
      c.advance(1000)
      return (await j(r)) as { id: string; number: number }
    }
    const tA = await create(user, 'Mine', 'alpha body')
    const tB = await create(user, 'Theirs', 'secret walrus body')
    const tU = await create(user, 'Nobody', 'unassigned body')
    const patch = async (n: number, body: unknown) => {
      const r = await req(admin, 'PATCH', `/api/agent/tickets/${n}`, body)
      expect(r.status).toBe(200)
    }
    await patch(tA.number, { assigneeId: agentA.userId })
    await patch(tB.number, { assigneeId: agentB.userId, status: 'waiting_user' })
    const setScope = async (agentVisibility: string) => {
      const r = await req(admin, 'PUT', '/api/admin/settings/workspace', { agentVisibility })
      expect(r.status).toBe(200)
    }
    const nums = async (s: { session: string }, qs = '') => {
      const r = await req(s, 'GET', `/api/agent/tickets${qs}`)
      expect(r.status).toBe(200)
      const b = await j(r)
      return {
        nums: b.items.map((i: { number: number }) => i.number).sort() as number[],
        counts: b.counts,
        total: b.total as number,
      }
    }
    const code = async (r: Response) => [r.status, (await j(r)).error?.code]
    return {
      ...c,
      user,
      agentA,
      agentB,
      admin,
      req,
      create,
      tA,
      tB,
      tU,
      setScope,
      nums,
      code,
    }
  }

  test('assigned_and_unassigned hides tickets of other agents from restricted agents', async () => {
    const c = await setup()
    // tB is also at SLA risk, so every view has something to hide
    await c.db
      .updateTable('tickets')
      .set({ status: 'in_progress', firstResponseDueAt: c.deps.now() - 1 })
      .where('id', '=', c.tB.id)
      .execute()
    await c.setScope('assigned_and_unassigned')

    const a = c.agentA
    expect((await c.nums(a)).nums).toEqual([c.tA.number, c.tU.number])
    expect(await c.nums(a)).toMatchObject({
      total: 2,
      counts: { all: 2, unassigned: 1, mine: 1, waiting: 0, sla_risk: 0 },
    })
    expect((await c.nums(a, '?view=unassigned')).nums).toEqual([c.tU.number])
    expect((await c.nums(a, '?view=mine')).nums).toEqual([c.tA.number])
    expect((await c.nums(a, '?view=sla_risk')).nums).toEqual([])
    expect((await c.nums(a, `?assigneeId=${c.agentB.userId}`)).nums).toEqual([])
    // searches: by number, subject, body
    for (const q of [`%23${c.tB.number}`, 'theirs', 'walrus']) {
      expect([q, (await c.nums(a, `?q=${q}`)).nums]).toEqual([q, []])
    }

    // every per-ticket entry point answers as if the ticket did not exist
    const hidden: [string, string, unknown?][] = [
      ['GET', `/api/agent/tickets/${c.tB.number}`],
      ['GET', `/api/tickets/${c.tB.number}`],
      ['PATCH', `/api/agent/tickets/${c.tB.number}`, { priority: 'high' }],
      ['PATCH', `/api/agent/tickets/${c.tB.number}`, { assigneeId: a.userId }],
      ['POST', `/api/tickets/${c.tB.number}/messages`, { body: 'hi' }],
      ['POST', `/api/tickets/${c.tB.number}/messages`, { body: 'note', kind: 'internal' }],
    ]
    for (const [method, path, body] of hidden) {
      const r = await c.req(a, method, path, body)
      expect([method, path, ...(await c.code(r))]).toEqual([method, path, 404, 'TICKET_NOT_FOUND'])
    }
    const row = await c.db
      .selectFrom('tickets')
      .selectAll()
      .where('id', '=', c.tB.id)
      .executeTakeFirstOrThrow()
    expect(row).toMatchObject({ priority: 'normal', assigneeId: c.agentB.userId })

    // visible ones still work
    expect((await c.req(a, 'GET', `/api/agent/tickets/${c.tU.number}`)).status).toBe(200)
    expect(
      (await c.req(a, 'PATCH', `/api/agent/tickets/${c.tU.number}`, { priority: 'high' })).status,
    ).toBe(200)

    // admins and the assignee are not restricted
    expect((await c.nums(c.admin)).nums).toEqual([c.tA.number, c.tB.number, c.tU.number])
    expect((await c.req(c.admin, 'GET', `/api/agent/tickets/${c.tB.number}`)).status).toBe(200)
    expect((await c.nums(c.agentB)).nums).toEqual([c.tB.number, c.tU.number])

    // back to "all": everything is visible again
    await c.setScope('all')
    expect((await c.nums(a)).nums).toEqual([c.tA.number, c.tB.number, c.tU.number])
    expect((await c.req(a, 'GET', `/api/agent/tickets/${c.tB.number}`)).status).toBe(200)
  })

  test('an agent always sees a ticket they requested themselves', async () => {
    const c = await setup()
    const own = await c.create(c.agentA, 'My own problem', 'help me')
    const r = await c.req(c.admin, 'PATCH', `/api/agent/tickets/${own.number}`, {
      assigneeId: c.agentB.userId,
    })
    expect(r.status).toBe(200)
    await c.setScope('assigned_and_unassigned')
    expect((await c.req(c.agentA, 'GET', `/api/tickets/${own.number}`)).status).toBe(200)
    const reply = await c.req(c.agentA, 'POST', `/api/tickets/${own.number}/messages`, {
      body: 'any news?',
    })
    expect(reply.status).toBe(201)
    // the queue stays assigned-and-unassigned only
    expect((await c.nums(c.agentA)).nums).not.toContain(own.number)
  })

  test('assertVisible throws 404 TICKET_NOT_FOUND for hidden tickets only', async () => {
    const c = await setup()
    await c.setScope('assigned_and_unassigned')
    const viewer = { userId: c.agentA.userId, role: 'agent' } as const
    await expect(
      assertVisible(c.deps, viewer, { assigneeId: c.agentB.userId }),
    ).rejects.toMatchObject({ status: 404, code: 'TICKET_NOT_FOUND' })
    await expect(assertVisible(c.deps, viewer, { assigneeId: null })).resolves.toBeUndefined()
    await expect(
      assertVisible(c.deps, { userId: c.admin.userId, role: 'admin' }, { assigneeId: 'x' }),
    ).resolves.toBeUndefined()
  })
})
