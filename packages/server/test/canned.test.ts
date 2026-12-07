import { afterAll, describe, expect, test } from 'vitest'
import { closeAll, createTestContext, dialectsUnderTest, loginAs } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('canned replies (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const other = await loginAs(c, { id: 13, email: 'b@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const post = async (s: { session: string }, title: string, shared = false, body = 'text') => {
      const r = await req(s, 'POST', '/api/agent/canned', { title, body, shared })
      expect(r.status).toBe(201)
      return (await j(r)) as { id: string; shared: boolean; ownerId: string | null }
    }
    const titles = async (s: { session: string }) =>
      (await j(await req(s, 'GET', '/api/agent/canned'))).items.map(
        (i: { title: string }) => i.title,
      )
    const code = async (r: Response) => [r.status, (await j(r)).error?.code]
    return { ...c, user, agent, other, admin, req, post, titles, code }
  }

  test('agent sees own and shared replies, not other agents personal ones', async () => {
    const c = await setup()
    await c.post(c.agent, 'mine')
    await c.post(c.other, 'theirs')
    await c.post(c.admin, 'team', true)
    expect(await c.titles(c.agent)).toEqual(['mine', 'team'])
    expect(await c.titles(c.other)).toEqual(['team', 'theirs'])
    expect(await c.titles(c.admin)).toEqual(['team'])
    const dto = (await j(await c.req(c.agent, 'GET', '/api/agent/canned'))).items[1]
    expect(dto).toMatchObject({ shared: true, ownerId: null, body: 'text' })
    expect(typeof dto.updatedAt).toBe('number')
    // requesters are not staff
    expect((await c.req(c.user, 'GET', '/api/agent/canned')).status).toBe(403)
  })

  test('only admins create or edit shared replies; owners edit their own', async () => {
    const c = await setup()
    const body = { title: 't', body: 'b', shared: true }
    expect(await c.code(await c.req(c.agent, 'POST', '/api/agent/canned', body))).toEqual([
      403,
      'FORBIDDEN',
    ])
    const shared = await c.post(c.admin, 'team', true)
    const mine = await c.post(c.agent, 'mine')

    // agents cannot touch shared ones, nor make theirs shared
    for (const m of ['PATCH', 'DELETE']) {
      expect(
        await c.code(await c.req(c.agent, m, `/api/agent/canned/${shared.id}`, { ...body })),
      ).toEqual([403, 'FORBIDDEN'])
    }
    expect(
      await c.code(await c.req(c.agent, 'PATCH', `/api/agent/canned/${mine.id}`, body)),
    ).toEqual([403, 'FORBIDDEN'])
    // nobody else touches a personal reply, admins included
    for (const s of [c.other, c.admin]) {
      expect(
        await c.code(
          await c.req(s, 'PATCH', `/api/agent/canned/${mine.id}`, { ...body, shared: false }),
        ),
      ).toEqual([403, 'FORBIDDEN'])
      expect((await c.req(s, 'DELETE', `/api/agent/canned/${mine.id}`)).status).toBe(403)
    }

    // owner edits and deletes
    c.advance(1000)
    const r = await c.req(c.agent, 'PATCH', `/api/agent/canned/${mine.id}`, {
      title: 'renamed',
      body: 'new',
      shared: false,
    })
    expect(r.status).toBe(200)
    expect(await j(r)).toMatchObject({ id: mine.id, title: 'renamed', body: 'new', shared: false })
    expect((await c.req(c.agent, 'DELETE', `/api/agent/canned/${mine.id}`)).status).toBe(204)
    expect(await c.titles(c.agent)).toEqual(['team'])

    // admin edits and deletes shared ones
    const e = await c.req(c.admin, 'PATCH', `/api/agent/canned/${shared.id}`, {
      title: 'team2',
      body: 'b',
      shared: true,
    })
    expect(e.status).toBe(200)
    expect(await c.titles(c.agent)).toEqual(['team2'])
    expect((await c.req(c.admin, 'DELETE', `/api/agent/canned/${shared.id}`)).status).toBe(204)
    expect(await c.titles(c.agent)).toEqual([])
    expect(await c.code(await c.req(c.admin, 'DELETE', `/api/agent/canned/${shared.id}`))).toEqual([
      404,
      'NOT_FOUND',
    ])
  })

  test('title 101 chars or body 5001 chars → 400', async () => {
    const c = await setup()
    const bad = [
      { title: 'x'.repeat(101), body: 'b', shared: false },
      { title: 't', body: 'x'.repeat(5001), shared: false },
    ]
    for (const b of bad) {
      expect((await c.req(c.agent, 'POST', '/api/agent/canned', b)).status).toBe(400)
    }
    const ok = await c.req(c.agent, 'POST', '/api/agent/canned', {
      title: 'x'.repeat(100),
      body: 'x'.repeat(5000),
      shared: false,
    })
    expect(ok.status).toBe(201)
    const mine = await c.post(c.agent, 'mine')
    expect((await c.req(c.agent, 'PATCH', `/api/agent/canned/${mine.id}`, bad[0])).status).toBe(400)
  })
})
