import { Hono } from 'hono'
import { afterAll, describe, expect, test } from 'vitest'
import { type AuthEnv, requireRole } from '../src/auth/middleware'
import { AppError } from '../src/errors'
import { closeAll, createTestContext, dialectsUnderTest } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('team and roles (%s)', (d) => {
  async function ctx(bootstrap?: string) {
    const c = await createTestContext({ dialect: d })
    if (bootstrap) c.deps.env.BOOTSTRAP_ADMIN_EMAILS = [bootstrap]
    c.sub2api.addUser({ token: 'adm', id: 1, email: 'root@x.com', role: 'admin' })
    c.sub2api.addUser({ token: 'agt', id: 2, email: 'agent@x.com' })
    c.sub2api.addUser({ token: 'usr', id: 3, email: 'user@x.com' })
    const login = async (token: string) => {
      const r = await c.app.request('/api/auth/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      expect(r.status).toBe(200)
      const b = await j(r)
      return { session: b.session as string, body: b }
    }
    const req = (session: string, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    return { ...c, login, req }
  }

  test('binds pending member case-insensitively', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    const add = await req(admin.session, 'POST', '/api/admin/team', {
      email: '  Agent@X.com ',
      role: 'agent',
    })
    expect(add.status).toBe(201)
    let list = await j(await req(admin.session, 'GET', '/api/admin/team'))
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ email: 'agent@x.com', pending: true, userId: null })
    const agent = await login('agt')
    expect(agent.body.user.role).toBe('agent')
    list = await j(await req(admin.session, 'GET', '/api/admin/team'))
    expect(list[0]).toMatchObject({
      pending: false,
      userId: agent.body.user.id,
      email: 'agent@x.com',
      sub2apiUserId: 2,
      role: 'agent',
      active: true,
    })
  })

  test('binds pending member added by sub2api user id', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    await req(admin.session, 'POST', '/api/admin/team', { sub2apiUserId: 2, role: 'agent' })
    expect((await login('agt')).body.user.role).toBe('agent')
  })

  test('adding an already-registered user takes effect immediately', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    const agent = await login('agt')
    await req(admin.session, 'POST', '/api/admin/team', { email: 'AGENT@x.com', role: 'agent' })
    const me = await j(await req(agent.session, 'GET', '/api/me'))
    expect(me.user.role).toBe('agent')
    const dup = await req(admin.session, 'POST', '/api/admin/team', {
      sub2apiUserId: 2,
      role: 'agent',
    })
    expect(dup.status).toBe(409)
  })

  test('removed agent loses access immediately', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    await req(admin.session, 'POST', '/api/admin/team', { email: 'agent@x.com', role: 'agent' })
    const agent = await login('agt')
    expect((await req(agent.session, 'GET', '/api/admin/team')).status).toBe(403)
    expect((await j(await req(agent.session, 'GET', '/api/me'))).user.role).toBe('agent')
    const [m] = await j(await req(admin.session, 'GET', '/api/admin/team'))
    expect((await req(admin.session, 'DELETE', `/api/admin/team/${m.id}`)).status).toBe(200)
    const me = await req(agent.session, 'GET', '/api/me')
    expect((await j(me)).user.role).toBe('user')
    expect((await req(agent.session, 'GET', '/api/admin/team')).status).toBe(403)
    expect((await req(admin.session, 'DELETE', `/api/admin/team/${m.id}`)).status).toBe(404)
  })

  test('deactivated member is a plain user; reactivating restores', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    await req(admin.session, 'POST', '/api/admin/team', { email: 'agent@x.com', role: 'agent' })
    const agent = await login('agt')
    const [m] = await j(await req(admin.session, 'GET', '/api/admin/team'))
    const off = await req(admin.session, 'PATCH', `/api/admin/team/${m.id}`, { active: false })
    expect(off.status).toBe(200)
    expect((await j(await req(agent.session, 'GET', '/api/me'))).user.role).toBe('user')
    await req(admin.session, 'PATCH', `/api/admin/team/${m.id}`, { active: true, role: 'admin' })
    expect((await j(await req(agent.session, 'GET', '/api/me'))).user.role).toBe('admin')
    expect(
      (await req(admin.session, 'PATCH', '/api/admin/team/nope', { active: true })).status,
    ).toBe(404)
  })

  test('pending row naming another sub2api id is not bound by email alone', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    await req(admin.session, 'POST', '/api/admin/team', {
      email: 'agent@x.com',
      sub2apiUserId: 99,
      role: 'admin',
    })
    const agent = await login('agt') // id 2, email agent@x.com
    expect(agent.body.user.role).toBe('user')
    const [m] = await j(await req(admin.session, 'GET', '/api/admin/team'))
    expect(m).toMatchObject({ pending: true, userId: null })
  })

  test('adding email+id naming two different existing users → 422', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    await login('agt')
    await login('usr')
    const r = await req(admin.session, 'POST', '/api/admin/team', {
      email: 'agent@x.com',
      sub2apiUserId: 3,
      role: 'agent',
    })
    expect(r.status).toBe(422)
    expect((await j(r)).error.code).toBe('MEMBER_IDENTITY_MISMATCH')
    expect(await j(await req(admin.session, 'GET', '/api/admin/team'))).toHaveLength(0)
  })

  test('email+id row whose id matches an existing user binds that user', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    const agent = await login('agt')
    await req(admin.session, 'POST', '/api/admin/team', {
      email: 'other@x.com',
      sub2apiUserId: 2,
      role: 'agent',
    })
    expect((await j(await req(agent.session, 'GET', '/api/me'))).user.role).toBe('agent')
  })

  test('bootstrap admin email', async () => {
    const { login } = await ctx('User@X.com'.toLowerCase())
    expect((await login('usr')).body.user.role).toBe('admin')
  })

  test('non-admin cannot manage team → 403', async () => {
    const { login, req } = await ctx()
    const user = await login('usr')
    for (const [m, p] of [
      ['GET', '/api/admin/team'],
      ['POST', '/api/admin/team'],
      ['PATCH', '/api/admin/team/x'],
      ['DELETE', '/api/admin/team/x'],
      ['GET', '/api/admin/categories'],
      ['POST', '/api/admin/categories'],
      ['PATCH', '/api/admin/categories/x'],
    ] as const) {
      const r = await req(user.session, m, p, m === 'GET' || m === 'DELETE' ? undefined : {})
      expect(r.status, `${m} ${p}`).toBe(403)
      expect((await j(r)).error.code).toBe('FORBIDDEN')
    }
  })

  test('requireRole rejects other roles with 403 FORBIDDEN', async () => {
    const h = new Hono<AuthEnv>()
    h.use('*', async (c, next) => {
      c.set('role', 'agent')
      await next()
    })
    h.get('/only-admin', requireRole('admin'), (c) => c.json({ ok: true }))
    h.get('/agent-ok', requireRole('agent', 'admin'), (c) => c.json({ ok: true }))
    h.onError((e, c) =>
      e instanceof AppError
        ? c.json({ error: { code: e.code } }, e.status as 403)
        : c.json({ error: { code: 'INTERNAL' } }, 500),
    )
    const denied = await h.request('/only-admin')
    expect(denied.status).toBe(403)
    expect((await j(denied)).error.code).toBe('FORBIDDEN')
    expect((await h.request('/agent-ok')).status).toBe(200)
  })

  test('duplicate member → 409 MEMBER_EXISTS', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    expect(
      (await req(admin.session, 'POST', '/api/admin/team', { email: 'a@x.com', role: 'agent' }))
        .status,
    ).toBe(201)
    const dup = await req(admin.session, 'POST', '/api/admin/team', {
      email: ' A@X.COM',
      role: 'admin',
    })
    expect(dup.status).toBe(409)
    expect((await j(dup)).error.code).toBe('MEMBER_EXISTS')
    await req(admin.session, 'POST', '/api/admin/team', { sub2apiUserId: 77, role: 'agent' })
    const dupId = await req(admin.session, 'POST', '/api/admin/team', {
      sub2apiUserId: 77,
      role: 'agent',
    })
    expect(dupId.status).toBe(409)
  })

  test('rejects blank email and invalid body', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    expect(
      (await req(admin.session, 'POST', '/api/admin/team', { email: '  ', role: 'agent' })).status,
    ).toBe(400)
    expect((await req(admin.session, 'POST', '/api/admin/team', { role: 'agent' })).status).toBe(
      400,
    )
    expect(
      (await req(admin.session, 'POST', '/api/admin/team', { email: 'a@x.com', role: 'user' }))
        .status,
    ).toBe(400)
  })

  test('audit: team.add / update / remove recorded with actor', async () => {
    const { login, req, db } = await ctx()
    const admin = await login('adm')
    const res = await req(admin.session, 'POST', '/api/admin/team', {
      email: 'a@x.com',
      role: 'agent',
    })
    const created = await j(res)
    await req(admin.session, 'PATCH', `/api/admin/team/${created.id}`, { active: false })
    await req(admin.session, 'DELETE', `/api/admin/team/${created.id}`)
    const rows = await db
      .selectFrom('auditLogs')
      .selectAll()
      .orderBy('createdAt')
      .orderBy('id')
      .execute()
    expect(rows.map((r) => r.action)).toEqual(['team.add', 'team.update', 'team.remove'])
    for (const r of rows) {
      expect(r.actorId).toBe(admin.body.user.id)
      expect(r.targetType).toBe('team_member')
      expect(r.targetId).toBe(created.id)
      expect(typeof r.createdAt).toBe('number')
    }
    expect(JSON.parse(rows[0]?.dataJson ?? '{}')).toMatchObject({ role: 'agent' })
  })

  test('out-of-range sub2apiUserId → 400', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    for (const sub2apiUserId of [0, 2147483648, 99999999999]) {
      const r = await req(admin.session, 'POST', '/api/admin/team', {
        sub2apiUserId,
        role: 'agent',
      })
      expect(r.status).toBe(400)
    }
  })
})
