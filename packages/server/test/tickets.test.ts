import { afterAll, describe, expect, test } from 'vitest'
import { closeTicket, replyToTicket } from '../src/domain/tickets'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('tickets (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const other = await loginAs(c, { id: 11, email: 'o@x.com' })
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
      return await j(r)
    }
    return { ...c, user, other, agent, categoryId, req, create }
  }

  test('create assigns sequential numbers', async () => {
    const { create } = await setup()
    const a = await create()
    const b = await create()
    const c = await create()
    expect([a.number, b.number, c.number]).toEqual([1, 2, 3])
    expect(a.numberLabel).toBe('#000001')
    expect(a).toMatchObject({ status: 'open', priority: 'normal', assignee: null })
    expect(a.requester).toMatchObject({ email: 'u@x.com' })
  })

  test('create rejects invalid or inactive category', async () => {
    const c = await setup()
    const off = await seedCategory(c, false)
    for (const categoryId of ['nope', off]) {
      const r = await c.req(c.user, 'POST', '/api/tickets', { subject: 's', categoryId, body: 'b' })
      expect(r.status).toBe(422)
      expect((await j(r)).error.code).toBe('CATEGORY_INVALID')
    }
  })

  test('subject length counts code points', async () => {
    const c = await setup()
    const ok = await c.req(c.user, 'POST', '/api/tickets', {
      subject: '😀'.repeat(200),
      categoryId: c.categoryId,
      body: 'b',
    })
    expect(ok.status).toBe(201)
    expect((await j(ok)).subject).toBe('😀'.repeat(200))
    const bad = await c.req(c.user, 'POST', '/api/tickets', {
      subject: '😀'.repeat(201),
      categoryId: c.categoryId,
      body: 'b',
    })
    expect(bad.status).toBe(400)
  })

  test("user cannot see others' tickets -> 404", async () => {
    const { create, other, agent, req } = await setup()
    const t = await create()
    for (const path of [`/api/tickets/${t.number}`, '/api/tickets/999', '/api/tickets/abc']) {
      const r = await req(other, 'GET', path)
      expect(r.status).toBe(404)
      expect((await j(r)).error.code).toBe('TICKET_NOT_FOUND')
    }
    const r = await req(other, 'POST', `/api/tickets/${t.number}/messages`, { body: 'x' })
    expect(r.status).toBe(404)
    expect((await req(agent, 'GET', `/api/tickets/${t.number}`)).status).toBe(200)
    const list = await j(await req(other, 'GET', '/api/tickets'))
    expect(list).toEqual({ items: [], total: 0, page: 1, pageSize: 20 })
  })

  test('list is own tickets by last activity desc, filterable by status', async () => {
    const { create, user, req, advance } = await setup()
    const a = await create()
    advance(1000)
    const b = await create()
    advance(1000)
    await req(user, 'POST', `/api/tickets/${a.number}/messages`, { body: 'bump' })
    const list = await j(await req(user, 'GET', '/api/tickets'))
    expect(list.items.map((t: { number: number }) => t.number)).toEqual([a.number, b.number])
    expect(list.total).toBe(2)
    await req(user, 'POST', `/api/tickets/${b.number}/close`)
    const closed = await j(await req(user, 'GET', '/api/tickets?status=closed&pageSize=1'))
    expect(closed.items.map((t: { number: number }) => t.number)).toEqual([b.number])
    expect(closed).toMatchObject({ total: 1, page: 1, pageSize: 1 })
  })

  test('internal notes hidden from requester', async () => {
    const { create, user, agent, req } = await setup()
    const t = await create()
    const n = await req(agent, 'POST', `/api/tickets/${t.number}/messages`, {
      body: 'secret',
      kind: 'internal',
    })
    expect(n.status).toBe(201)
    const mine = await j(await req(user, 'GET', `/api/tickets/${t.number}`))
    expect(mine.messages.map((m: { body: string }) => m.body)).toEqual(['first'])
    const staff = await j(await req(agent, 'GET', `/api/tickets/${t.number}`))
    expect(staff.messages.map((m: { body: string }) => m.body)).toEqual(['first', 'secret'])
    expect(staff.ticket.status).toBe('open')
    expect(staff.ticket.firstResponseAt).toBeNull()
  })

  test('agent reply moves open->in_progress and sets firstResponseAt', async () => {
    const { create, agent, req, advance } = await setup()
    const t = await create()
    advance(5000)
    const r = await req(agent, 'POST', `/api/tickets/${t.number}/messages`, { body: 'hi' })
    expect(r.status).toBe(201)
    const b = await j(r)
    expect(b.ticket.status).toBe('in_progress')
    expect(b.ticket.firstResponseAt).toBe(t.createdAt + 5000)
    expect(b.ticket.lastActivityAt).toBe(t.createdAt + 5000)
    expect(b.message).toMatchObject({
      kind: 'public',
      body: 'hi',
      author: { username: expect.any(String), isStaff: true },
    })
    advance(5000)
    const b2 = await j(
      await req(agent, 'POST', `/api/tickets/${t.number}/messages`, { body: 'again' }),
    )
    expect(b2.ticket.firstResponseAt).toBe(t.createdAt + 5000)
  })

  test('user reply on waiting_user returns to in_progress when assigned, open when not', async () => {
    const c = await setup()
    const t1 = await c.create()
    const t2 = await c.create()
    for (const t of [t1, t2]) {
      await c.req(c.agent, 'POST', `/api/tickets/${t.number}/messages`, {
        body: 'q',
        setStatus: 'waiting_user',
      })
    }
    await c.db
      .updateTable('tickets')
      .set({ assigneeId: c.agent.userId })
      .where('number', '=', t1.number)
      .execute()
    const r1 = await j(
      await c.req(c.user, 'POST', `/api/tickets/${t1.number}/messages`, { body: 'a' }),
    )
    const r2 = await j(
      await c.req(c.user, 'POST', `/api/tickets/${t2.number}/messages`, { body: 'a' }),
    )
    expect(r1.ticket.status).toBe('in_progress')
    expect(r1.ticket.assignee).toMatchObject({ id: c.agent.userId })
    expect(r2.ticket.status).toBe('open')
  })

  test('status change writes event message', async () => {
    const { create, user, agent, req } = await setup()
    const t = await create()
    await req(agent, 'POST', `/api/tickets/${t.number}/messages`, {
      body: 'done',
      setStatus: 'resolved',
    })
    const d = await j(await req(user, 'GET', `/api/tickets/${t.number}`))
    expect(d.ticket.status).toBe('resolved')
    expect(d.ticket.resolvedAt).toEqual(expect.any(Number))
    const ev = d.messages.filter((m: { kind: string }) => m.kind === 'event')
    expect(ev).toHaveLength(1)
    expect(ev[0].event).toEqual({ type: 'status', from: 'open', to: 'resolved' })
    expect(ev[0].author).toMatchObject({ id: agent.userId })
    // user closes -> another event, closedAt set
    const c = await j(await req(user, 'POST', `/api/tickets/${t.number}/close`))
    expect(c.status).toBe('closed')
    expect(c.closedAt).toEqual(expect.any(Number))
    const d2 = await j(await req(user, 'GET', `/api/tickets/${t.number}`))
    expect(d2.messages.filter((m: { kind: string }) => m.kind === 'event')).toHaveLength(2)
  })

  test('closed ticket rejects reply -> 409 INVALID_TRANSITION', async () => {
    const { create, user, agent, req } = await setup()
    const t = await create()
    expect((await req(user, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(200)
    for (const s of [user, agent]) {
      const r = await req(s, 'POST', `/api/tickets/${t.number}/messages`, { body: 'x' })
      expect(r.status).toBe(409)
      expect((await j(r)).error.code).toBe('INVALID_TRANSITION')
    }
    const again = await req(user, 'POST', `/api/tickets/${t.number}/close`)
    expect(again.status).toBe(409)
  })

  test('only the requester can close', async () => {
    const { create, other, agent, req } = await setup()
    const t = await create()
    expect((await req(other, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(404)
    expect((await req(agent, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(403)
  })

  test('user cannot post internal -> 403', async () => {
    const { create, user, req } = await setup()
    const t = await create()
    const r = await req(user, 'POST', `/api/tickets/${t.number}/messages`, {
      body: 'x',
      kind: 'internal',
    })
    expect(r.status).toBe(403)
  })

  test('numeric fields are numbers on every dialect', async () => {
    const { create, agent, req } = await setup()
    const t = await create()
    await req(agent, 'POST', `/api/tickets/${t.number}/messages`, {
      body: 'x',
      setStatus: 'resolved',
    })
    const d = await j(await req(agent, 'GET', `/api/tickets/${t.number}`))
    const list = await j(await req(agent, 'GET', '/api/tickets'))
    for (const tk of [t, d.ticket, ...list.items]) {
      expect(typeof tk.number).toBe('number')
      for (const [k, v] of Object.entries(tk)) {
        if (k.endsWith('At')) expect(v === null || typeof v === 'number').toBe(true)
      }
    }
    for (const m of d.messages) expect(typeof m.createdAt).toBe('number')
    expect(typeof list.total).toBe('number')
  })

  test('markdown body stored verbatim', async () => {
    const { create, user, req } = await setup()
    const raw = '<script>x</script> **b**'
    const t = await create(user, { body: raw })
    const d = await j(await req(user, 'GET', `/api/tickets/${t.number}`))
    expect(d.messages[0].body).toBe(raw)
  })

  test('context is stored and returned', async () => {
    const { create } = await setup()
    const t = await create(undefined, { context: { model: 'gpt', requestId: 'r1' } })
    expect(t.context).toEqual({ model: 'gpt', requestId: 'r1' })
  })

  test('late reply cannot reopen a ticket closed concurrently', async () => {
    const c = await setup()
    const t = await c.create()
    const agentUser = await c.db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', c.agent.userId)
      .executeTakeFirstOrThrow()
    await expect(
      replyToTicket(
        c.deps,
        { user: agentUser, role: 'agent' },
        t.number,
        { body: 'late', attachmentIds: [], kind: 'public' },
        {
          // the requester closes after the agent has read the (open) ticket
          afterRead: async () => {
            expect((await c.req(c.user, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(200)
          },
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'TICKET_CHANGED' })
    const d = await j(await c.req(c.agent, 'GET', `/api/tickets/${t.number}`))
    expect(d.ticket.status).toBe('closed')
    expect(d.messages.map((m: { kind: string }) => m.kind)).toEqual(['public', 'event'])
    expect(d.messages[1].event).toEqual({ type: 'status', from: 'open', to: 'closed' })
  })

  test('close racing an agent status change writes nothing inconsistent', async () => {
    const c = await setup()
    const t = await c.create()
    const userRow = await c.db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', c.user.userId)
      .executeTakeFirstOrThrow()
    await expect(
      closeTicket(c.deps, { user: userRow, role: 'user' }, t.number, {
        afterRead: async () => {
          await c.req(c.agent, 'POST', `/api/tickets/${t.number}/messages`, { body: 'x' })
        },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'TICKET_CHANGED' })
    const d = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    expect(d.ticket.status).toBe('in_progress')
    expect(d.ticket.closedAt).toBeNull()
    expect(d.messages.filter((m: { kind: string }) => m.kind === 'event')).toHaveLength(1)
  })

  test('internal note does not change requester-visible activity fields', async () => {
    const { create, user, agent, req, advance } = await setup()
    const t = await create()
    advance(10_000)
    await req(agent, 'POST', `/api/tickets/${t.number}/messages`, { body: 'n', kind: 'internal' })
    const d = await j(await req(user, 'GET', `/api/tickets/${t.number}`))
    expect(d.ticket.updatedAt).toBe(t.updatedAt)
    expect(d.ticket.lastActivityAt).toBe(t.lastActivityAt)
    const list = await j(await req(user, 'GET', '/api/tickets'))
    expect(list.items[0].lastActivityAt).toBe(t.lastActivityAt)
  })

  test('oversized context field → 400', async () => {
    const c = await setup()
    const r = await c.req(c.user, 'POST', '/api/tickets', {
      subject: 's',
      categoryId: c.categoryId,
      body: 'b',
      context: { requestId: 'x'.repeat(201) },
    })
    expect(r.status).toBe(400)
    expect((await j(r)).error.code).toBe('VALIDATION_FAILED')
  })

  test('ticket numbers beyond int4 are 404, never 500', async () => {
    const c = await setup()
    await c.create()
    for (const n of ['2147483648', '9999999999', '999999999999999']) {
      const r = await c.req(c.user, 'GET', `/api/tickets/${n}`)
      expect(r.status).toBe(404)
      expect((await j(r)).error.code).toBe('TICKET_NOT_FOUND')
      const m = await c.req(c.user, 'POST', `/api/tickets/${n}/messages`, { body: 'x' })
      expect(m.status).toBe(404)
      expect((await c.req(c.user, 'POST', `/api/tickets/${n}/close`)).status).toBe(404)
    }
  })

  test('list pageSize is capped at 50', async () => {
    const c = await setup()
    expect((await c.req(c.user, 'GET', '/api/tickets?pageSize=50')).status).toBe(200)
    expect((await c.req(c.user, 'GET', '/api/tickets?pageSize=51')).status).toBe(400)
  })
})
