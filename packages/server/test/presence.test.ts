import { PRESENCE_TTL_MS } from '@sub2api-ticket/shared'
import { afterAll, describe, expect, test } from 'vitest'
import { purgePresence } from '../src/domain/presence'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('presence (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const a = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const b = await loginAs(c, { id: 13, email: 'b@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
    const categoryId = await seedCategory(c)
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const create = async () => {
      const r = await req(user, 'POST', '/api/tickets', { subject: 'Help', categoryId, body: 'b' })
      expect(r.status).toBe(201)
      c.advance(1000)
      return (await j(r)) as { id: string; number: number }
    }
    const report = (s: { session: string }, n: number, mode = 'viewing') =>
      req(s, 'POST', `/api/agent/tickets/${n}/presence`, { mode })
    return { ...c, user, a, b, admin, req, create, report }
  }

  test('presence shows other active viewers and expires after 45s', async () => {
    const c = await setup()
    const t = await c.create()
    const first = await j(await c.report(c.a, t.number))
    expect(first).toEqual({ others: [] })
    const sinceB = c.deps.now()
    const seenByB = await j(await c.report(c.b, t.number))
    expect(seenByB.others).toEqual([
      { userId: c.a.userId, name: expect.any(String), mode: 'viewing', since: expect.any(Number) },
    ])
    const seenByA = await j(await c.report(c.a, t.number))
    expect(seenByA.others).toEqual([
      { userId: c.b.userId, name: expect.any(String), mode: 'viewing', since: sinceB },
    ])
    expect(seenByA.others[0].name).not.toBe('')

    c.advance(46_000)
    expect((await j(await c.report(c.a, t.number))).others).toEqual([])

    // B reports replying, A sees it
    await c.report(c.b, t.number, 'replying')
    expect((await j(await c.report(c.a, t.number))).others).toMatchObject([
      { userId: c.b.userId, mode: 'replying' },
    ])

    // DELETE clears only the caller's own mark
    expect((await c.req(c.b, 'DELETE', `/api/agent/tickets/${t.number}/presence`)).status).toBe(204)
    expect((await j(await c.report(c.a, t.number))).others).toEqual([])
    expect(
      (await j(await c.report(c.b, t.number))).others.map((o: { userId: string }) => o.userId),
    ).toEqual([c.a.userId])
  })

  test('presence respects visibility', async () => {
    const c = await setup()
    const t = await c.create()
    const assign = await c.req(c.admin, 'PATCH', `/api/agent/tickets/${t.number}`, {
      assigneeId: c.b.userId,
    })
    expect(assign.status).toBe(200)
    const set = await c.req(c.admin, 'PUT', '/api/admin/settings/workspace', {
      agentVisibility: 'assigned_and_unassigned',
    })
    expect(set.status).toBe(200)
    for (const [m, body] of [
      ['POST', { mode: 'viewing' }],
      ['DELETE', undefined],
    ] as const) {
      const r = await c.req(c.a, m, `/api/agent/tickets/${t.number}/presence`, body)
      expect([r.status, (await j(r)).error?.code]).toEqual([404, 'TICKET_NOT_FOUND'])
    }
    expect((await c.report(c.b, t.number)).status).toBe(200)
    expect((await c.report(c.a, 99999)).status).toBe(404)
    // requesters are not staff
    expect((await c.report(c.user, t.number)).status).toBe(403)
    // invalid mode
    expect((await c.report(c.b, t.number, 'typing')).status).toBe(400)
  })

  test('purgePresence deletes rows older than TTL', async () => {
    const c = await setup()
    const t = await c.create()
    await c.report(c.a, t.number)
    c.advance(PRESENCE_TTL_MS - 1000)
    await c.report(c.b, t.number)
    expect(await purgePresence(c.deps)).toEqual({ deleted: 0 })
    c.advance(2000)
    expect(await purgePresence(c.deps)).toEqual({ deleted: 1 })
    const left = await c.db.selectFrom('ticketPresence').select('userId').execute()
    expect(left).toEqual([{ userId: c.b.userId }])
    c.advance(PRESENCE_TTL_MS)
    expect(await purgePresence(c.deps)).toEqual({ deleted: 1 })
  })
})
