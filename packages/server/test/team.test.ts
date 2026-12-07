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

describe.each(dialectsUnderTest())('listAssignees (%s)', (d) => {
  test('one query, same roles as resolveRole for admins, agents, removed members and users', async () => {
    const { listAssignees, resolveRole } = await import('../src/domain/users')
    const { uuidv7 } = await import('../src/ids')
    const c = await createTestContext({ dialect: d })
    c.deps.env.BOOTSTRAP_ADMIN_EMAILS = ['boot@x.com']
    const people = [
      { id: 1, email: 'root@x.com', role: 'admin' as const }, // sub2api admin
      { id: 2, email: 'Boot@X.com', role: 'user' as const }, // bootstrap admin (case-insensitive)
      { id: 3, email: 'agent@x.com', role: 'user' as const, member: 'agent' },
      { id: 4, email: 'teamadmin@x.com', role: 'user' as const, member: 'admin' },
      { id: 5, email: 'gone@x.com', role: 'user' as const, member: 'agent', active: 0 },
      { id: 6, email: 'user@x.com', role: 'user' as const },
      {
        id: 7,
        email: 'disabled@x.com',
        role: 'user' as const,
        member: 'agent',
        status: 'disabled',
      },
      { id: 8, email: 'odd@x.com', role: 'user' as const, member: 'viewer' },
    ]
    for (const p of people) {
      c.sub2api.addUser({ token: `t${p.id}`, id: p.id, email: p.email, role: p.role })
      const r = await c.app.request('/api/auth/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: `t${p.id}` }),
      })
      expect(r.status).toBe(200)
      const userId = (await j(r)).user.id as string
      if (p.member) {
        await c.db
          .insertInto('teamMembers')
          .values({
            id: uuidv7(),
            userId,
            sub2apiUserId: p.id,
            emailLower: p.email.toLowerCase(),
            role: p.member,
            active: p.active ?? 1,
            createdBy: null,
            createdAt: c.deps.now(),
          })
          .execute()
      }
      if (p.status) {
        await c.db.updateTable('users').set({ status: p.status }).where('id', '=', userId).execute()
      }
    }

    let queries = 0
    const counted = c.db.withPlugin({
      transformQuery: (a) => {
        queries++
        return a.node
      },
      transformResult: async (a) => a.result,
    })
    const got = await listAssignees({ ...c.deps, db: counted })
    expect(queries).toBe(1)

    const expected = []
    const users = await c.db
      .selectFrom('users')
      .selectAll()
      .where('status', '=', 'active')
      .orderBy('username')
      .orderBy('id')
      .execute()
    for (const u of users) {
      const role = await resolveRole(c.db, u, c.deps.env.BOOTSTRAP_ADMIN_EMAILS)
      if (role === 'agent' || role === 'admin') {
        expected.push({ id: u.id, username: u.username, email: u.email, role })
      }
    }
    expect(got).toEqual(expected)
    expect(got.map((a) => `${a.email}:${a.role}`).sort()).toEqual(
      ['Boot@X.com:admin', 'agent@x.com:agent', 'root@x.com:admin', 'teamadmin@x.com:admin'].sort(),
    )
  })
})
