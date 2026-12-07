import { afterAll, describe, expect, test } from 'vitest'
import { deleteTag, renameTag } from '../src/domain/tags'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('tags (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const other = await loginAs(c, { id: 13, email: 'b@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
    const categoryId = await seedCategory(c)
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
    const putTags = (s: { session: string }, n: number, tags: string[]) =>
      req(s, 'PUT', `/api/agent/tickets/${n}/tags`, { tags })
    const code = async (r: Response) => [r.status, (await j(r)).error?.code]
    const tagRows = () => c.db.selectFrom('tags').selectAll().orderBy('nameLower').execute()
    const audits = (action: string) =>
      c.db
        .selectFrom('auditLogs')
        .selectAll()
        .where('action', '=', action)
        .orderBy('createdAt')
        .orderBy('id')
        .execute()
    return { ...c, user, agent, other, admin, req, create, putTags, code, tagRows, audits }
  }

  test('tags are created on first use, case-insensitively unique, display keeps first casing', async () => {
    const c = await setup()
    const t = await c.create()
    const before = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    c.advance(5000)

    let r = await c.putTags(c.agent, t.number, ['Billing'])
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({ tags: ['Billing'] })
    r = await c.putTags(c.agent, t.number, ['billing', 'API'])
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({ tags: ['Billing', 'API'] })
    const rows = await c.tagRows()
    expect(rows).toHaveLength(2)
    expect(rows.map((x) => [x.name, x.nameLower])).toEqual([
      ['API', 'api'],
      ['Billing', 'billing'],
    ])

    // the staff ticket DTO and the queue read them back
    const detail = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t.number}`))
    expect(detail.ticket.tags).toEqual(['API', 'Billing'])
    const queue = await j(await c.req(c.agent, 'GET', '/api/agent/tickets?tag=billing'))
    expect(queue.items.map((i: { number: number }) => i.number)).toEqual([t.number])

    // listing, for every staff member
    const list = await j(await c.req(c.agent, 'GET', '/api/agent/tags'))
    expect(list.items).toEqual(rows.map((x) => ({ id: x.id, name: x.name })))

    // trimmed, de-duplicated case-insensitively; a no-op write changes nothing
    r = await c.putTags(c.agent, t.number, ['  api ', 'API', 'Billing'])
    expect(await j(r)).toEqual({ tags: ['API', 'Billing'] })
    const audit = await c.audits('ticket.tags')
    expect(audit).toHaveLength(2)
    expect(audit.map((a) => JSON.parse(a.dataJson as string))).toEqual([
      { added: ['Billing'], removed: [] },
      { added: ['API'], removed: [] },
    ])
    expect(audit[0]).toMatchObject({
      actorId: c.agent.userId,
      targetType: 'ticket',
      targetId: t.id,
    })

    // removing all; the tag itself stays for reuse
    r = await c.putTags(c.agent, t.number, [])
    expect(await j(r)).toEqual({ tags: [] })
    expect(await c.tagRows()).toHaveLength(2)
    expect(await c.db.selectFrom('ticketTags').selectAll().execute()).toEqual([])
    // tags are internal: they never touch what the requester can see
    const mine = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    expect(mine.ticket.tags).toBeUndefined()
    expect(mine.ticket.updatedAt).toBe(before.ticket.updatedAt)
    expect(mine.ticket.lastActivityAt).toBe(before.ticket.lastActivityAt)
  })

  test('more than 10 tags → 422 TOO_MANY_TAGS; empty or 33-char name → 422 TAG_INVALID', async () => {
    const c = await setup()
    const t = await c.create()
    const eleven = Array.from({ length: 11 }, (_, i) => `t${i}`)
    expect(await c.code(await c.putTags(c.agent, t.number, eleven))).toEqual([422, 'TOO_MANY_TAGS'])
    for (const bad of ['', '   ', 'x'.repeat(33)]) {
      expect(await c.code(await c.putTags(c.agent, t.number, ['ok', bad]))).toEqual([
        422,
        'TAG_INVALID',
      ])
    }
    expect(await c.tagRows()).toEqual([])

    // limits are inclusive; length counts code points; duplicates count once
    const ten = [...eleven.slice(0, 9), 'é'.repeat(16) + '😀'.repeat(16), 'T0']
    const r = await c.putTags(c.agent, t.number, ten)
    expect(r.status).toBe(200)
    expect((await j(r)).tags).toHaveLength(10)
  })

  test('closed and hidden tickets; who may tag', async () => {
    const c = await setup()
    const t = await c.create()
    const closed = await c.create('Done')
    expect((await c.req(c.user, 'POST', `/api/tickets/${closed.number}/close`)).status).toBe(200)
    expect(await c.code(await c.putTags(c.agent, closed.number, ['x']))).toEqual([
      409,
      'TICKET_CLOSED',
    ])
    expect(await c.code(await c.putTags(c.agent, 999, ['x']))).toEqual([404, 'TICKET_NOT_FOUND'])
    expect(await c.code(await c.putTags(c.user, t.number, ['x']))).toEqual([403, 'FORBIDDEN'])
    expect(await c.code(await c.req(c.user, 'GET', '/api/agent/tags'))).toEqual([403, 'FORBIDDEN'])

    // restricted agents cannot tag tickets of other agents
    expect(
      (
        await c.req(c.admin, 'PATCH', `/api/agent/tickets/${t.number}`, {
          assigneeId: c.other.userId,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await c.req(c.admin, 'PUT', '/api/admin/settings/workspace', {
          agentVisibility: 'assigned_and_unassigned',
        })
      ).status,
    ).toBe(200)
    expect(await c.code(await c.putTags(c.agent, t.number, ['x']))).toEqual([
      404,
      'TICKET_NOT_FOUND',
    ])
    expect((await c.putTags(c.other, t.number, ['x'])).status).toBe(200)
    expect(await c.tagRows()).toHaveLength(1)
  })

  test('admin rename merges into existing name → 409 TAG_EXISTS; delete removes from tickets', async () => {
    const c = await setup()
    const t1 = await c.create()
    const t2 = await c.create()
    await c.putTags(c.agent, t1.number, ['Billing', 'API'])
    await c.putTags(c.agent, t2.number, ['billing'])
    const [api, billing] = await c.tagRows()
    if (!api || !billing) throw new Error('missing tags')

    const rename = (s: { session: string }, id: string, name: unknown) =>
      c.req(s, 'PATCH', `/api/admin/tags/${id}`, { name })
    expect(await c.code(await rename(c.admin, api.id, ' BILLING '))).toEqual([409, 'TAG_EXISTS'])
    expect(await c.code(await rename(c.admin, api.id, ''))).toEqual([422, 'TAG_INVALID'])
    expect(await c.code(await rename(c.admin, api.id, 'y'.repeat(33)))).toEqual([
      422,
      'TAG_INVALID',
    ])
    expect(await c.code(await rename(c.agent, api.id, 'Api'))).toEqual([403, 'FORBIDDEN'])
    expect(await c.code(await rename(c.admin, 'nope', 'x'))).toEqual([404, 'TAG_NOT_FOUND'])

    // a new casing of the same name, and a new name
    let r = await rename(c.admin, api.id, ' Api ')
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({ id: api.id, name: 'Api' })
    r = await rename(c.admin, billing.id, 'Payments')
    expect(await j(r)).toEqual({ id: billing.id, name: 'Payments' })
    expect((await c.tagRows()).map((x) => [x.name, x.nameLower])).toEqual([
      ['Api', 'api'],
      ['Payments', 'payments'],
    ])
    const detail = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t2.number}`))
    expect(detail.ticket.tags).toEqual(['Payments'])
    expect((await c.audits('tag.rename')).map((a) => JSON.parse(a.dataJson as string))).toEqual([
      { from: 'API', to: 'Api' },
      { from: 'Billing', to: 'Payments' },
    ])

    // delete: gone from every ticket, closed ones included
    expect((await c.req(c.user, 'POST', `/api/tickets/${t2.number}/close`)).status).toBe(200)
    expect(await c.code(await c.req(c.agent, 'DELETE', `/api/admin/tags/${billing.id}`))).toEqual([
      403,
      'FORBIDDEN',
    ])
    r = await c.req(c.admin, 'DELETE', `/api/admin/tags/${billing.id}`)
    expect(r.status).toBe(204)
    expect(await r.text()).toBe('')
    expect((await c.tagRows()).map((x) => x.name)).toEqual(['Api'])
    expect(
      (await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t1.number}`))).ticket.tags,
    ).toEqual(['Api'])
    expect(
      (await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t2.number}`))).ticket.tags,
    ).toEqual([])
    const del = await c.audits('tag.delete')
    expect(del).toHaveLength(1)
    expect(del[0]).toMatchObject({ targetType: 'tag', targetId: billing.id })
    expect(JSON.parse(del[0]?.dataJson as string)).toEqual({ name: 'Payments', tickets: 2 })
    expect(await c.code(await c.req(c.admin, 'DELETE', `/api/admin/tags/${billing.id}`))).toEqual([
      404,
      'TAG_NOT_FOUND',
    ])

    // the freed name can be used again
    r = await c.putTags(c.agent, t1.number, ['Api', 'payments'])
    expect(await j(r)).toEqual({ tags: ['Api', 'payments'] })
  })

  test('renameTag racing deleteTag returns 404 and writes no audit', async () => {
    const c = await setup()
    const t = await c.create()
    await c.putTags(c.agent, t.number, ['Billing'])
    const [tag] = await c.tagRows()
    if (!tag) throw new Error('missing tag')
    await expect(
      renameTag(c.deps, c.admin.userId, tag.id, 'Payments', {
        // the tag is deleted between rename's read and its write
        afterRead: () => deleteTag(c.deps, c.admin.userId, tag.id),
      }),
    ).rejects.toMatchObject({ status: 404, code: 'TAG_NOT_FOUND' })
    expect(await c.tagRows()).toEqual([])
    expect(await c.audits('tag.rename')).toEqual([])
    expect(await c.audits('tag.delete')).toHaveLength(1)
  })
})
