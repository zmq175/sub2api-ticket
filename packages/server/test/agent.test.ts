import { afterAll, describe, expect, test } from 'vitest'
import { patchTicket } from '../src/domain/tickets'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('agent api (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'Alice@x.com' })
    const user2 = await loginAs(c, { id: 11, email: 'bob_100%@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const agent2 = await loginAs(c, { id: 13, email: 'a2@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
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
      return await j(r)
    }
    const row = async (id: string) =>
      c.db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    const list = async (s: { session: string }, qs = '') =>
      j(await req(s, 'GET', `/api/agent/tickets${qs}`))
    const nums = (r: { items: { number: number }[] }) => r.items.map((i) => i.number)
    return {
      ...c,
      user,
      user2,
      agent,
      agent2,
      admin,
      categoryId,
      req,
      create,
      row,
      list,
      nums,
      seedCategory,
    }
  }

  test('queue views and counts', async () => {
    const c = await setup()
    const t1 = await c.create() // open, unassigned
    const t2 = await c.create() // assigned to agent, in_progress
    const t3 = await c.create() // assigned to agent2, waiting_user
    const t4 = await c.create() // unassigned, resolved
    await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t2.number}`, {
      assigneeId: c.agent.userId,
      status: 'in_progress',
    })
    await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t3.number}`, {
      assigneeId: c.agent2.userId,
      status: 'waiting_user',
    })
    await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t4.number}`, { status: 'resolved' })
    const sorted = (r: { items: { number: number }[] }) => c.nums(r).sort()
    expect(sorted(await c.list(c.agent, '?view=unassigned'))).toEqual([t1.number])
    expect(sorted(await c.list(c.agent, '?view=mine'))).toEqual([t2.number])
    expect(sorted(await c.list(c.agent, '?view=waiting'))).toEqual([t3.number])
    const all = await c.list(c.agent, '?view=all')
    expect(sorted(all)).toEqual([1, 2, 3, 4])
    expect(all).toMatchObject({
      total: 4,
      page: 1,
      pageSize: 20,
      counts: { unassigned: 1, mine: 1, waiting: 1, all: 4 },
    })
    // counts ignore other filters
    const filtered = await c.list(c.agent, '?view=waiting&priority=urgent')
    expect(filtered.items).toEqual([])
    expect(filtered.counts).toEqual({ unassigned: 1, mine: 1, waiting: 1, sla_risk: 0, all: 4 })
    // closed tickets leave "mine"
    await c.req(c.user, 'POST', `/api/tickets/${t2.number}/close`)
    expect((await c.list(c.agent, '?view=mine')).counts.mine).toBe(0)
  })

  test('queue sorts urgent first then oldest activity', async () => {
    const c = await setup()
    const a = await c.create(c.user, { priority: 'normal' })
    const b = await c.create(c.user, { priority: 'urgent' })
    const e = await c.create(c.user, { priority: 'low' })
    const f = await c.create(c.user, { priority: 'urgent' })
    const g = await c.create(c.user, { priority: 'high' })
    const r = await c.list(c.agent)
    expect(c.nums(r)).toEqual([b.number, f.number, g.number, a.number, e.number])
  })

  test('search by #number and email', async () => {
    const c = await setup()
    const t1 = await c.create(c.user, { subject: 'Billing 100%' })
    const t2 = await c.create(c.user2, { subject: 'Other' })
    await c.create(c.user, { subject: 'a_b' })
    expect(c.nums(await c.list(c.agent, `?q=${encodeURIComponent('#2')}`))).toEqual([t2.number])
    expect(c.nums(await c.list(c.agent, '?q=000001'))).toEqual([t1.number])
    expect(c.nums(await c.list(c.agent, '?q=alice')).sort()).toEqual([1, 3])
    expect(c.nums(await c.list(c.agent, '?q=BILLING'))).toEqual([t1.number])
    expect(c.nums(await c.list(c.agent, `?q=${encodeURIComponent('100%')}`)).sort()).toEqual([
      t1.number,
      t2.number,
    ])
    // % and _ are literals, not wildcards
    expect(c.nums(await c.list(c.agent, `?q=${encodeURIComponent('%')}`)).sort()).toEqual([
      t1.number,
      t2.number,
    ])
    expect(c.nums(await c.list(c.agent, `?q=${encodeURIComponent('a_b')}`))).toEqual([3])
    expect(await c.list(c.agent, `?q=${encodeURIComponent('a%b')}`)).toMatchObject({ total: 0 })
  })

  test('assign to non-agent is 422; agents, team admins and sub2api admins are valid', async () => {
    const c = await setup()
    const t = await c.create()
    const bad = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, {
      assigneeId: c.user.userId,
    })
    expect(bad.status).toBe(422)
    expect((await j(bad)).error.code).toBe('ASSIGNEE_INVALID')
    const missing = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, {
      assigneeId: 'nope',
    })
    expect(missing.status).toBe(422)
    const ok = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, {
      assigneeId: c.admin.userId,
    })
    expect(ok.status).toBe(200)
    expect((await j(ok)).assignee).toMatchObject({ id: c.admin.userId })
    // deactivated team member is no longer valid
    await c.db
      .updateTable('teamMembers')
      .set({ active: 0 })
      .where('userId', '=', c.agent2.userId)
      .execute()
    const off = await c.req(c.admin, 'PATCH', `/api/agent/tickets/${t.number}`, {
      assigneeId: c.agent2.userId,
    })
    expect(off.status).toBe(422)
    // unassign
    const un = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, { assigneeId: null })
    expect((await j(un)).assignee).toBeNull()
  })

  test('assignees lists active agents and admins', async () => {
    const c = await setup()
    await c.db
      .updateTable('teamMembers')
      .set({ active: 0 })
      .where('userId', '=', c.agent2.userId)
      .execute()
    const r = await j(await c.req(c.agent, 'GET', '/api/agent/assignees'))
    expect(r.map((x: { id: string }) => x.id).sort()).toEqual(
      [c.agent.userId, c.admin.userId].sort(),
    )
    const adm = r.find((x: { id: string }) => x.id === c.admin.userId)
    expect(adm).toEqual({
      id: c.admin.userId,
      username: expect.any(String),
      email: 'adm@x.com',
      role: 'admin',
    })
    expect(r.find((x: { id: string }) => x.id === c.agent.userId).role).toBe('agent')
  })

  test('patch writes event + audit per field', async () => {
    const c = await setup()
    const t = await c.create()
    const cat2 = await seedCategory(c)
    c.advance(5000)
    const r = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, {
      status: 'resolved',
      priority: 'high',
      categoryId: cat2,
      assigneeId: c.agent2.userId,
    })
    expect(r.status).toBe(200)
    const body = await j(r)
    expect(body).toMatchObject({ status: 'resolved', priority: 'high', categoryId: cat2 })
    expect(body.resolvedAt).toBe(c.deps.now())
    expect(body.updatedAt).toBe(c.deps.now())
    const d = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t.number}`))
    const events = d.messages.filter((m: { kind: string }) => m.kind === 'event')
    expect(events.map((m: { event: { type: string } }) => m.event.type).sort()).toEqual([
      'assignee',
      'category',
      'priority',
      'status',
    ])
    const ev = (type: string) =>
      events.find((m: { event: { type: string } }) => m.event.type === type).event
    expect(ev('status')).toEqual({ type: 'status', from: 'open', to: 'resolved' })
    expect(ev('priority')).toEqual({ type: 'priority', from: 'normal', to: 'high' })
    expect(ev('category')).toEqual({
      type: 'category',
      from: { id: t.categoryId, nameZh: '计费', nameEn: 'Billing' },
      to: { id: cat2, nameZh: '计费', nameEn: 'Billing' },
    })
    expect(ev('assignee')).toEqual({
      type: 'assignee',
      from: null,
      to: { id: c.agent2.userId, username: expect.any(String) },
    })
    const audits = await c.db.selectFrom('auditLogs').selectAll().orderBy('action').execute()
    expect(audits.map((a) => a.action).sort()).toEqual([
      'ticket.assign',
      'ticket.update',
      'ticket.update',
      'ticket.update',
    ])
    expect(audits.every((a) => a.actorId === c.agent.userId && a.targetId === t.id)).toBe(true)
    // a no-op patch writes nothing
    const before = (await c.db.selectFrom('messages').selectAll().execute()).length
    const same = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, {
      priority: 'high',
    })
    expect(same.status).toBe(200)
    expect((await c.db.selectFrom('messages').selectAll().execute()).length).toBe(before)
  })

  test('patch status uses the state machine and closed is terminal', async () => {
    const c = await setup()
    const t = await c.create()
    const same = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, { status: 'open' })
    expect(same.status).toBe(409)
    const closed = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, {
      status: 'closed',
    })
    expect((await j(closed)).closedAt).toBe(c.deps.now())
    const reopen = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, {
      status: 'open',
    })
    expect(reopen.status).toBe(409)
    expect((await j(reopen)).error.code).toBe('TICKET_CLOSED')
  })

  test('closed tickets are terminal: every metadata patch → 409 TICKET_CLOSED, nothing written', async () => {
    const c = await setup()
    const t = await c.create()
    const other = await c.seedCategory(c)
    await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, { status: 'closed' })
    const before = (await c.db.selectFrom('messages').selectAll().execute()).length
    const audits = (await c.db.selectFrom('auditLogs').selectAll().execute()).length
    for (const body of [
      { priority: 'urgent' },
      { categoryId: other },
      { categoryId: 'nope' },
      { assigneeId: c.agent.userId },
      { assigneeId: null },
      { status: 'open', priority: 'low' },
    ]) {
      const r = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, body)
      expect(r.status).toBe(409)
      expect((await j(r)).error.code).toBe('TICKET_CLOSED')
    }
    expect((await c.db.selectFrom('messages').selectAll().execute()).length).toBe(before)
    expect((await c.db.selectFrom('auditLogs').selectAll().execute()).length).toBe(audits)
    const d = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t.number}`))
    expect(d.ticket).toMatchObject({ status: 'closed', priority: 'normal', assignee: null })
  })

  test('patch rejects invalid category and unknown ticket', async () => {
    const c = await setup()
    const t = await c.create()
    const bad = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, {
      categoryId: 'nope',
    })
    expect(bad.status).toBe(422)
    expect((await j(bad)).error.code).toBe('CATEGORY_INVALID')
    expect(
      (await c.req(c.agent, 'PATCH', '/api/agent/tickets/999', { priority: 'low' })).status,
    ).toBe(404)
    expect((await c.req(c.agent, 'GET', '/api/agent/tickets/999')).status).toBe(404)
  })

  test('patch racing another change writes nothing inconsistent', async () => {
    const c = await setup()
    const t = await c.create()
    const agentRow = await c.row(c.agent.userId)
    c.advance(10)
    await expect(
      patchTicket(
        c.deps,
        { user: agentRow, role: 'agent' },
        t.number,
        { priority: 'urgent', assigneeId: c.agent.userId },
        {
          // another agent changes the priority after our read
          afterRead: async () => {
            c.advance(5)
            const r = await c.req(c.agent2, 'PATCH', `/api/agent/tickets/${t.number}`, {
              priority: 'low',
            })
            expect(r.status).toBe(200)
            c.advance(5)
          },
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'TICKET_CHANGED' })
    const d = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t.number}`))
    expect(d.ticket).toMatchObject({ priority: 'low', assignee: null })
    const events = d.messages.filter((m: { kind: string }) => m.kind === 'event')
    expect(events.map((m: { event: unknown }) => m.event)).toEqual([
      { type: 'priority', from: 'normal', to: 'low' },
    ])
    expect(await c.db.selectFrom('auditLogs').select('id').execute()).toHaveLength(1)
  })

  test('patch racing a requester close does not reopen or write events', async () => {
    const c = await setup()
    const t = await c.create()
    const agentRow = await c.row(c.agent.userId)
    c.advance(10)
    await expect(
      patchTicket(
        c.deps,
        { user: agentRow, role: 'agent' },
        t.number,
        { status: 'in_progress', priority: 'high' },
        {
          afterRead: async () => {
            c.advance(5)
            expect((await c.req(c.user, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(200)
            c.advance(5)
          },
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'TICKET_CHANGED' })
    const d = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t.number}`))
    expect(d.ticket).toMatchObject({ status: 'closed', priority: 'normal' })
    expect(await c.db.selectFrom('auditLogs').select('id').execute()).toHaveLength(0)
  })

  test('regular user is 403 on /api/agent/*; no session is 401', async () => {
    const c = await setup()
    const t = await c.create()
    for (const [m, p] of [
      ['GET', '/api/agent/tickets'],
      ['GET', `/api/agent/tickets/${t.number}`],
      ['PATCH', `/api/agent/tickets/${t.number}`],
      ['GET', '/api/agent/assignees'],
    ] as const) {
      expect(
        (await c.req(c.user, m, p, m === 'PATCH' ? { priority: 'low' } : undefined)).status,
      ).toBe(403)
    }
    expect((await c.app.request('/api/agent/tickets')).status).toBe(401)
  })

  test('removed agent loses access immediately', async () => {
    const c = await setup()
    expect((await c.req(c.agent, 'GET', '/api/agent/tickets')).status).toBe(200)
    await c.db.deleteFrom('teamMembers').where('userId', '=', c.agent.userId).execute()
    expect((await c.req(c.agent, 'GET', '/api/agent/tickets')).status).toBe(403)
    expect((await c.req(c.agent, 'GET', '/api/agent/assignees')).status).toBe(403)
  })

  test('removal through the admin API revokes /api/agent access with the same session', async () => {
    const c = await setup()
    const mem = (await j(await c.req(c.admin, 'GET', '/api/admin/team'))).find(
      (x: { userId: string }) => x.userId === c.agent.userId,
    )
    expect((await c.req(c.agent, 'GET', '/api/agent/tickets')).status).toBe(200)
    expect((await c.req(c.admin, 'DELETE', `/api/admin/team/${mem.id}`)).status).toBe(200)
    expect((await c.req(c.agent, 'GET', '/api/agent/tickets')).status).toBe(403)
  })

  test('numbers beyond int4: detail/patch 404, search matches nothing', async () => {
    const c = await setup()
    await c.create()
    for (const n of ['2147483648', '9999999999']) {
      expect((await c.req(c.agent, 'GET', `/api/agent/tickets/${n}`)).status).toBe(404)
      const p = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${n}`, { priority: 'low' })
      expect(p.status).toBe(404)
      expect((await j(p)).error.code).toBe('TICKET_NOT_FOUND')
    }
    for (const q of ['12345678901', '#2147483648', '9999999999999999999']) {
      const r = await c.req(c.agent, 'GET', `/api/agent/tickets?q=${encodeURIComponent(q)}`)
      expect(r.status).toBe(200)
      expect(await j(r)).toMatchObject({ total: 0, items: [] })
    }
    expect((await c.req(c.agent, 'GET', '/api/agent/tickets?pageSize=51')).status).toBe(400)
  })
})
