import { afterAll, describe, expect, test } from 'vitest'
import { closeAll, createTestContext, dialectsUnderTest, loginAs } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('notification prefs (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
    const req = (s: { session: string } | null, method: string, body?: unknown) =>
      c.app.request('/api/me/notifications', {
        method,
        headers: {
          ...(s ? { authorization: `Bearer ${s.session}` } : {}),
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    return { ...c, user, agent, admin, req }
  }

  test('prefs endpoint validates per role', async () => {
    const c = await setup()
    // defaults: everything on
    expect(await j(await c.req(c.user, 'GET'))).toEqual({ replies: true })
    expect(await j(await c.req(c.agent, 'GET'))).toEqual({
      newTicket: true,
      assigned: true,
      userReply: true,
    })
    expect(await j(await c.req(c.admin, 'GET'))).toEqual({
      newTicket: true,
      assigned: true,
      userReply: true,
    })

    // requester: only `replies`
    const ok = await c.req(c.user, 'PUT', { replies: false })
    expect(ok.status).toBe(200)
    expect(await j(ok)).toEqual({ replies: false })
    expect(await j(await c.req(c.user, 'GET'))).toEqual({ replies: false })
    for (const bad of [{ newTicket: false }, { replies: 'no' }, { replies: true, extra: 1 }, []]) {
      const r = await c.req(c.user, 'PUT', bad)
      expect(r.status).toBe(400)
      expect((await j(r)).error.code).toBe('VALIDATION_FAILED')
    }

    // staff: only `newTicket`, `assigned`, `userReply`; partial updates merge
    for (const bad of [{ replies: false }, { assigned: 1 }, { userReply: null }]) {
      expect((await c.req(c.agent, 'PUT', bad)).status).toBe(400)
    }
    const put = await c.req(c.agent, 'PUT', { assigned: false })
    expect(await j(put)).toEqual({ newTicket: true, assigned: false, userReply: true })
    const full = await c.req(c.agent, 'PUT', { newTicket: false, assigned: false, userReply: true })
    expect(await j(full)).toEqual({ newTicket: false, assigned: false, userReply: true })
    expect(await j(await c.req(c.agent, 'GET'))).toEqual({
      newTicket: false,
      assigned: false,
      userReply: true,
    })
    // one user's prefs do not leak into another's
    expect(await j(await c.req(c.admin, 'GET'))).toEqual({
      newTicket: true,
      assigned: true,
      userReply: true,
    })

    const row = await c.db
      .selectFrom('notificationPrefs')
      .selectAll()
      .where('userId', '=', c.agent.userId)
      .executeTakeFirstOrThrow()
    expect(JSON.parse(row.prefsJson)).toMatchObject({
      newTicket: false,
      assigned: false,
      userReply: true,
    })
  })

  test('prefs endpoint requires a session', async () => {
    const c = await setup()
    expect((await c.req(null, 'GET')).status).toBe(401)
    expect((await c.req(null, 'PUT', { replies: false })).status).toBe(401)
  })

  // Ruling R1: scoped (link) sessions arrive in Task 8, which adds this test.
  test.todo('prefs endpoint is 403 SCOPE_RESTRICTED for a scoped session')
})
