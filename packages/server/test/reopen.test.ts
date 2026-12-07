import { afterAll, describe, expect, test } from 'vitest'
import {
  closeAll,
  createTestContext,
  dialectsUnderTest,
  linkSession,
  loginAs,
  seedCategory,
} from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const MIN = 60_000

describe.each(dialectsUnderTest())('reopen and requester-side status rules (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const other = await loginAs(c, { id: 11, email: 'o@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const agent2 = await loginAs(c, { id: 13, email: 'a2@x.com', role: 'agent' })
    const categoryId = await seedCategory(c)
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const create = async (s = user) => {
      const r = await req(s, 'POST', '/api/tickets', { subject: 'Help', categoryId, body: 'first' })
      expect(r.status).toBe(201)
      c.advance(MIN)
      return (await j(r)) as { id: string; number: number; createdAt: number }
    }
    const patch = async (n: number, body: unknown) => {
      const r = await req(agent, 'PATCH', `/api/agent/tickets/${n}`, body)
      expect(r.status).toBe(200)
      c.advance(MIN)
    }
    const reply = async (s: { session: string }, n: number, body: Record<string, unknown> = {}) =>
      req(s, 'POST', `/api/tickets/${n}/messages`, { body: 'hi', ...body })
    const row = (id: string) =>
      c.db.selectFrom('tickets').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    const num = (v: number | string | null) => (v === null ? null : Number(v))
    const events = async (n: number) =>
      (await j(await req(agent, 'GET', `/api/agent/tickets/${n}`))).messages.filter(
        (m: { kind: string }) => m.kind === 'event',
      )
    const code = async (r: Response) => [r.status, (await j(r)).error?.code]
    return {
      ...c,
      user,
      other,
      agent,
      agent2,
      categoryId,
      req,
      create,
      patch,
      reply,
      row,
      num,
      events,
      code,
    }
  }

  test('reopen: resolved goes back to in_progress when assigned, open when not', async () => {
    const c = await setup()
    const assigned = await c.create()
    const loose = await c.create()
    await c.patch(assigned.number, { assigneeId: c.agent.userId, status: 'resolved' })
    await c.patch(loose.number, { status: 'resolved' })
    expect(c.num((await c.row(assigned.id)).resolvedAt)).toEqual(expect.any(Number))

    const now = c.deps.now()
    const r1 = await c.req(c.user, 'POST', `/api/tickets/${assigned.number}/reopen`)
    expect(r1.status).toBe(200)
    // same shape as the requester's GET /api/tickets/:number
    const out = await j(r1)
    expect(out).toEqual(await j(await c.req(c.user, 'GET', `/api/tickets/${assigned.number}`)))
    expect(Object.keys(out).sort()).toEqual(['messages', 'ticket'])
    const t1 = out.ticket
    expect(t1).toMatchObject({ status: 'in_progress', resolvedAt: null })
    expect(t1).not.toHaveProperty('sla')
    expect(out.messages.at(-1)).toMatchObject({
      kind: 'event',
      event: { type: 'status', from: 'resolved', to: 'in_progress' },
    })
    const row1 = await c.row(assigned.id)
    expect(row1.resolvedAt).toBeNull()
    expect(c.num(row1.statusChangedAt)).toBe(now)
    expect(c.num(row1.updatedAt)).toBe(now)
    const ev = (await c.events(assigned.number)).at(-1)
    expect(ev).toMatchObject({
      event: { type: 'status', from: 'resolved', to: 'in_progress' },
      author: { id: c.user.userId },
      createdAt: now,
    })

    const r2 = await c.req(c.user, 'POST', `/api/tickets/${loose.number}/reopen`)
    expect(r2.status).toBe(200)
    expect((await j(r2)).ticket).toMatchObject({ status: 'open', resolvedAt: null })
    expect((await c.events(loose.number)).at(-1).event).toEqual({
      type: 'status',
      from: 'resolved',
      to: 'open',
    })
  })

  test('reopen: only the requester, only from resolved', async () => {
    const c = await setup()
    const t = await c.create()
    // open → 409
    expect(await c.code(await c.req(c.user, 'POST', `/api/tickets/${t.number}/reopen`))).toEqual([
      409,
      'INVALID_TRANSITION',
    ])
    await c.patch(t.number, { status: 'resolved' })
    // staff who did not request it: 403; another user cannot even see it: 404
    expect(await c.code(await c.req(c.agent, 'POST', `/api/tickets/${t.number}/reopen`))).toEqual([
      403,
      'FORBIDDEN',
    ])
    expect(await c.code(await c.req(c.other, 'POST', `/api/tickets/${t.number}/reopen`))).toEqual([
      404,
      'TICKET_NOT_FOUND',
    ])
    expect((await c.row(t.id)).status).toBe('resolved')
    // closed → 409
    expect((await c.req(c.user, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(200)
    expect(await c.code(await c.req(c.user, 'POST', `/api/tickets/${t.number}/reopen`))).toEqual([
      409,
      'INVALID_TRANSITION',
    ])
  })

  test('reopen works from an email link session, for that ticket only', async () => {
    const c = await setup()
    const a = await c.create()
    const b = await c.create()
    await c.patch(a.number, { status: 'resolved' })
    await c.patch(b.number, { status: 'resolved' })
    const s = await linkSession(c, { ticketId: a.id, number: a.number, userId: c.user.userId })
    expect(await c.code(await c.req(s, 'POST', `/api/tickets/${b.number}/reopen`))).toEqual([
      403,
      'SCOPE_RESTRICTED',
    ])
    const ok = await c.req(s, 'POST', `/api/tickets/${a.number}/reopen`)
    expect(ok.status).toBe(200)
    expect((await j(ok)).ticket.status).toBe('open')
    expect((await c.row(b.id)).status).toBe('resolved')
  })

  test('user reply on resolved clears resolved_at', async () => {
    const c = await setup()
    const t = await c.create()
    await c.patch(t.number, { assigneeId: c.agent.userId, status: 'resolved' })
    const r = await c.reply(c.user, t.number)
    expect(r.status).toBe(201)
    expect((await j(r)).ticket).toMatchObject({ status: 'in_progress', resolvedAt: null })
    expect((await c.row(t.id)).resolvedAt).toBeNull()
  })

  test('staff replying on a ticket they requested is treated as a user reply', async () => {
    const c = await setup()
    // before any staff response: no first response, status unchanged
    const t = await c.create(c.agent)
    const now = c.deps.now()
    const r = await c.reply(c.agent, t.number, { body: 'more details' })
    expect(r.status).toBe(201)
    let row = await c.row(t.id)
    expect(row).toMatchObject({ status: 'open', firstResponseAt: null, lastAgentReplyAt: null })
    expect(c.num(row.lastUserReplyAt)).toBe(now)

    // another agent asks for info; the requesting agent answers like a user would
    c.advance(MIN)
    expect((await c.reply(c.agent2, t.number, { setStatus: 'waiting_user' })).status).toBe(201)
    await c.patch(t.number, { assigneeId: c.agent2.userId })
    const agentReplyAt = c.num((await c.row(t.id)).lastAgentReplyAt)
    const later = c.deps.now()
    expect((await c.reply(c.agent, t.number, { body: 'here it is' })).status).toBe(201)
    row = await c.row(t.id)
    expect(row.status).toBe('in_progress')
    expect(c.num(row.lastUserReplyAt)).toBe(later)
    expect(c.num(row.lastAgentReplyAt)).toBe(agentReplyAt)
    // an internal note from the requesting agent is still a staff note
    const note = await c.reply(c.agent, t.number, { body: 'note', kind: 'internal' })
    expect(note.status).toBe(201)
    expect((await j(note)).message.kind).toBe('internal')
  })

  test('closed ticket still accepts internal notes from staff, rejects public replies', async () => {
    const c = await setup()
    const t = await c.create()
    expect((await c.req(c.user, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(200)
    const before = await c.row(t.id)
    c.advance(MIN)
    const note = await c.reply(c.agent, t.number, { body: 'post-mortem', kind: 'internal' })
    expect(note.status).toBe(201)
    const after = await c.row(t.id)
    expect(after).toEqual(before)
    expect(await c.code(await c.reply(c.agent, t.number, { body: 'public' }))).toEqual([
      409,
      'INVALID_TRANSITION',
    ])
    expect(await c.code(await c.reply(c.user, t.number, { body: 'public' }))).toEqual([
      409,
      'INVALID_TRANSITION',
    ])
  })
})
