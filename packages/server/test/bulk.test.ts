import { afterAll, describe, expect, test } from 'vitest'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('bulk actions (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const agent2 = await loginAs(c, { id: 13, email: 'b@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
    const categoryId = await seedCategory(c)
    const now = c.deps.now()
    const valueJson = JSON.stringify({
      enabled: true,
      provider: 'smtp',
      fromName: 'Support',
      fromAddress: 'support@x.com',
      replyTo: '',
      smtp: { host: 'smtp.x.com', port: 465, secure: 'tls', username: '', passwordSealed: null },
      resendApiKeySealed: null,
    })
    await c.db.insertInto('settings').values({ key: 'email', valueJson, updatedAt: now }).execute()
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const create = async (subject = 'Help') => {
      const r = await req(user, 'POST', '/api/tickets', { subject, categoryId, body: 'body' })
      expect(r.status).toBe(201)
      c.advance(1000)
      return (await j(r)) as { id: string; number: number }
    }
    const bulk = (s: { session: string }, numbers: number[], action: Record<string, unknown>) =>
      req(s, 'POST', '/api/agent/tickets/bulk', { numbers, action })
    const code = async (r: Response) => [r.status, (await j(r)).error?.code]
    const ticket = (id: string) =>
      c.db.selectFrom('tickets').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    const tagsOf = async (s: { session: string }, n: number) =>
      (await j(await req(s, 'GET', `/api/agent/tickets/${n}`))).ticket.tags as string[]
    const events = (ticketId: string) =>
      c.db
        .selectFrom('messages')
        .select('eventJson')
        .where('ticketId', '=', ticketId)
        .where('kind', '=', 'event')
        .orderBy('id')
        .execute()
    const audits = (ticketId: string) =>
      c.db
        .selectFrom('auditLogs')
        .select(['action', 'actorId'])
        .where('targetId', '=', ticketId)
        .orderBy('id')
        .execute()
    const notifications = (ticketId: string) =>
      c.db
        .selectFrom('notificationEvents')
        .select(['recipientId', 'kind'])
        .where('ticketId', '=', ticketId)
        .where('kind', '!=', 'ticket_created')
        .orderBy('kind')
        .execute()
    return {
      ...c,
      user,
      agent,
      agent2,
      admin,
      req,
      create,
      bulk,
      code,
      ticket,
      tagsOf,
      events,
      audits,
      notifications,
    }
  }

  test('bulk assigns, changes status, adds and removes tags per ticket, reporting failures individually', async () => {
    const c = await setup()
    const ts = [await c.create(), await c.create(), await c.create(), await c.create()]
    const closed = await c.create('Closed')
    expect((await c.req(c.user, 'POST', `/api/tickets/${closed.number}/close`)).status).toBe(200)
    for (const t of [ts[0], ts[1]]) {
      const r = await c.req(c.agent, 'PUT', `/api/agent/tickets/${t?.number}/tags`, {
        tags: ['Old', 'Keep'],
      })
      expect(r.status).toBe(200)
    }
    c.advance(1000)

    const numbers = [ts[0], ts[1], closed, ts[2], ts[3]].map((t) => t?.number as number)
    const r = await c.bulk(c.agent, numbers, {
      assigneeId: c.agent2.userId,
      status: 'resolved',
      addTags: ['VIP', 'keep'],
      removeTags: ['old'],
    })
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({
      results: numbers.map((number) =>
        number === closed.number
          ? { number, ok: false, code: 'TICKET_CLOSED' }
          : { number, ok: true },
      ),
    })

    for (const t of ts) {
      expect(await c.ticket(t.id)).toMatchObject({
        assigneeId: c.agent2.userId,
        status: 'resolved',
        resolvedAt: c.deps.now(),
        statusChangedAt: c.deps.now(),
      })
      expect((await c.events(t.id)).map((e) => JSON.parse(e.eventJson as string).type)).toEqual([
        'status',
        'assignee',
      ])
      const audit = (await c.audits(t.id)).filter((a) => a.actorId === c.agent.userId)
      const tagged = t === ts[0] || t === ts[1]
      expect(audit.map((a) => a.action)).toEqual([
        ...(tagged ? ['ticket.tags'] : []),
        'ticket.update',
        'ticket.assign',
        'ticket.tags',
      ])
      expect(await c.notifications(t.id)).toEqual([
        { recipientId: c.agent2.userId, kind: 'ticket_assigned' },
        { recipientId: c.user.userId, kind: 'ticket_resolved' },
      ])
    }
    // display names come from the stored tags; removal is case-insensitive
    expect(await c.tagsOf(c.agent, ts[0]?.number as number)).toEqual(['Keep', 'VIP'])
    expect(await c.tagsOf(c.agent, ts[2]?.number as number)).toEqual(['Keep', 'VIP'])
    const added = await c.db
      .selectFrom('auditLogs')
      .select('dataJson')
      .where('targetId', '=', ts[0]?.id as string)
      .where('action', '=', 'ticket.tags')
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow()
    expect(JSON.parse(added.dataJson as string)).toEqual({ added: ['VIP'], removed: ['Old'] })

    // the closed ticket is untouched
    expect(await c.ticket(closed.id)).toMatchObject({ status: 'closed', assigneeId: null })
    expect(await c.tagsOf(c.agent, closed.number)).toEqual([])
    expect(await c.audits(closed.id)).toEqual([])

    // repeating it changes nothing and still succeeds; a status already reached is not an error
    c.advance(1000)
    const again = await j(
      await c.bulk(c.agent, numbers, { assigneeId: c.agent2.userId, status: 'resolved' }),
    )
    expect(again.results.filter((x: { ok: boolean }) => x.ok)).toHaveLength(4)
    expect(await c.events(ts[0]?.id as string)).toHaveLength(2)
  })

  test('per-ticket tag limit, unassign, duplicates', async () => {
    const c = await setup()
    const full = await c.create()
    const other = await c.create()
    const nine = Array.from({ length: 9 }, (_, i) => `t${i}`)
    expect(
      (await c.req(c.agent, 'PUT', `/api/agent/tickets/${full.number}/tags`, { tags: nine }))
        .status,
    ).toBe(200)
    const r = await j(
      await c.bulk(c.agent, [full.number, other.number, full.number], {
        addTags: ['a', 'b', 'T0'],
      }),
    )
    expect(r.results).toEqual([
      { number: full.number, ok: false, code: 'TOO_MANY_TAGS' },
      { number: other.number, ok: true },
    ])
    expect(await c.tagsOf(c.agent, full.number)).toHaveLength(9)
    // `t0` already exists, so it keeps its first spelling
    expect(await c.tagsOf(c.agent, other.number)).toEqual(['a', 'b', 't0'])

    // removing makes room in the same action
    const r2 = await j(
      await c.bulk(c.agent, [full.number], { addTags: ['a', 'b'], removeTags: ['t1'] }),
    )
    expect(r2.results).toEqual([{ number: full.number, ok: true }])
    expect(await c.tagsOf(c.agent, full.number)).toHaveLength(10)

    // assign, then unassign
    await c.bulk(c.agent, [other.number], { assigneeId: c.agent.userId })
    expect(await c.ticket(other.id)).toMatchObject({ assigneeId: c.agent.userId })
    const r3 = await j(await c.bulk(c.agent, [other.number], { assigneeId: null }))
    expect(r3.results).toEqual([{ number: other.number, ok: true }])
    expect(await c.ticket(other.id)).toMatchObject({ assigneeId: null })
  })

  test('bulk respects visibility', async () => {
    const c = await setup()
    const mine = await c.create()
    const theirs = await c.create()
    const nobody = await c.create()
    const assign = async (n: number, assigneeId: string) =>
      expect(
        (await c.req(c.admin, 'PATCH', `/api/agent/tickets/${n}`, { assigneeId })).status,
      ).toBe(200)
    await assign(mine.number, c.agent.userId)
    await assign(theirs.number, c.agent2.userId)
    expect(
      (
        await c.req(c.admin, 'PUT', '/api/admin/settings/workspace', {
          agentVisibility: 'assigned_and_unassigned',
        })
      ).status,
    ).toBe(200)
    const before = await c.ticket(theirs.id)

    const r = await j(
      await c.bulk(c.agent, [mine.number, theirs.number, nobody.number, 99999, 2 ** 31], {
        status: 'waiting_user',
        addTags: ['x'],
      }),
    )
    expect(r.results).toEqual([
      { number: mine.number, ok: true },
      { number: theirs.number, ok: false, code: 'TICKET_NOT_FOUND' },
      { number: nobody.number, ok: true },
      { number: 99999, ok: false, code: 'TICKET_NOT_FOUND' },
      { number: 2 ** 31, ok: false, code: 'TICKET_NOT_FOUND' },
    ])
    expect(await c.ticket(theirs.id)).toEqual(before)
    expect(await c.tagsOf(c.admin, theirs.number)).toEqual([])
    expect(await c.ticket(nobody.id)).toMatchObject({ status: 'waiting_user' })

    // admins see everything
    const r2 = await j(await c.bulk(c.admin, [theirs.number], { addTags: ['x'] }))
    expect(r2.results).toEqual([{ number: theirs.number, ok: true }])
  })

  test('bulk over 20 numbers → 400; request-level validation', async () => {
    const c = await setup()
    const t = await c.create()
    const many = Array.from({ length: 21 }, (_, i) => i + 1)
    expect(await c.code(await c.bulk(c.agent, many, { status: 'open' }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ])
    expect(await c.code(await c.bulk(c.agent, [], { status: 'open' }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ])
    expect(await c.code(await c.bulk(c.agent, [t.number], {}))).toEqual([400, 'VALIDATION_FAILED'])
    expect(await c.code(await c.bulk(c.agent, [t.number], { addTags: [' '] }))).toEqual([
      422,
      'TAG_INVALID',
    ])
    expect(
      await c.code(await c.bulk(c.agent, [t.number], { removeTags: ['z'.repeat(33)] })),
    ).toEqual([422, 'TAG_INVALID'])
    const eleven = Array.from({ length: 11 }, (_, i) => `t${i}`)
    expect(await c.code(await c.bulk(c.agent, [t.number], { addTags: eleven }))).toEqual([
      422,
      'TOO_MANY_TAGS',
    ])
    expect(await c.code(await c.bulk(c.agent, [t.number], { assigneeId: c.user.userId }))).toEqual([
      422,
      'ASSIGNEE_INVALID',
    ])
    expect(await c.code(await c.bulk(c.user, [t.number], { status: 'open' }))).toEqual([
      403,
      'FORBIDDEN',
    ])
    expect(await c.ticket(t.id)).toMatchObject({ status: 'open', assigneeId: null })
    expect(await c.db.selectFrom('tags').selectAll().execute()).toEqual([])
  })
})
