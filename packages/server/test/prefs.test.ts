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
    const staffDefaults = {
      newTicket: true,
      assigned: true,
      userReply: true,
      replies: true,
      slaWarning: true,
    }
    expect(await j(await c.req(c.agent, 'GET'))).toEqual(staffDefaults)
    expect(await j(await c.req(c.admin, 'GET'))).toEqual(staffDefaults)

    // requester: only `replies`
    const ok = await c.req(c.user, 'PUT', { replies: false })
    expect(ok.status).toBe(200)
    expect(await j(ok)).toEqual({ replies: false })
    expect(await j(await c.req(c.user, 'GET'))).toEqual({ replies: false })
    for (const bad of [
      { newTicket: false },
      { slaWarning: false },
      { replies: 'no' },
      { replies: true, extra: 1 },
      [],
    ]) {
      const r = await c.req(c.user, 'PUT', bad)
      expect(r.status).toBe(400)
      expect((await j(r)).error.code).toBe('VALIDATION_FAILED')
    }

    // staff: `newTicket`, `assigned`, `userReply`, plus `replies` (tickets they filed themselves)
    // and `slaWarning`; partial updates merge
    for (const bad of [{ assigned: 1 }, { userReply: null }, { slaWarning: 'off' }, { x: true }]) {
      expect((await c.req(c.agent, 'PUT', bad)).status).toBe(400)
    }
    const put = await c.req(c.agent, 'PUT', { assigned: false })
    expect(await j(put)).toEqual({ ...staffDefaults, assigned: false })
    const full = await c.req(c.agent, 'PUT', {
      newTicket: false,
      assigned: false,
      userReply: true,
      replies: false,
      slaWarning: false,
    })
    const saved = {
      newTicket: false,
      assigned: false,
      userReply: true,
      replies: false,
      slaWarning: false,
    }
    expect(await j(full)).toEqual(saved)
    expect(await j(await c.req(c.agent, 'GET'))).toEqual(saved)
    // one user's prefs do not leak into another's
    expect(await j(await c.req(c.admin, 'GET'))).toEqual(staffDefaults)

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

  // Ruling R1: link sessions cannot read or change notification prefs.
  test('prefs endpoint is 403 SCOPE_RESTRICTED for a scoped session', async () => {
    const c = await setup()
    const categoryId = await seedCategory(c)
    for (const who of [c.user, c.agent]) {
      const created = await c.app.request('/api/tickets', {
        method: 'POST',
        headers: { authorization: `Bearer ${c.user.session}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'S', categoryId, body: 'b' }),
      })
      const t = await j(created)
      const scoped = await linkSession(c, { ticketId: t.id, number: t.number, userId: who.userId })
      for (const [method, body] of [['GET'], ['PUT', { replies: false }]] as const) {
        const r = await c.req(scoped, method, body)
        expect(r.status).toBe(403)
        expect((await j(r)).error.code).toBe('SCOPE_RESTRICTED')
      }
    }
    // nothing was written
    expect(await j(await c.req(c.user, 'GET'))).toEqual({ replies: true })
  })
})
