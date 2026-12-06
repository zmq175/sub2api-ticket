import { afterAll, describe, expect, test } from 'vitest'
import { closeAll, createTestContext, dialectsUnderTest } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('categories (%s)', (d) => {
  async function ctx() {
    const c = await createTestContext({ dialect: d })
    c.sub2api.addUser({ token: 'adm', id: 1, email: 'root@x.com', role: 'admin' })
    c.sub2api.addUser({ token: 'usr', id: 3, email: 'user@x.com' })
    const login = async (token: string) => {
      const r = await c.app.request('/api/auth/exchange', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      const b = await j(r)
      return { session: b.session as string, userId: b.user.id as string }
    }
    const req = (session: string, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    return { ...c, login, req }
  }

  test('create, list, sort, deactivate', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    const user = await login('usr')
    const mk = async (nameZh: string, sort: number) => {
      const r = await req(admin.session, 'POST', '/api/admin/categories', {
        nameZh,
        nameEn: `${nameZh}-en`,
        sort,
      })
      expect(r.status).toBe(201)
      return await j(r)
    }
    const b = await mk('乙', 1)
    await mk('丙', 0)
    await mk('甲', 1)
    const names = async (path: string, s: string) =>
      (await j(await req(s, 'GET', path))).map((c: { nameZh: string }) => c.nameZh)
    // sort asc, then nameZh asc ("乙" < "甲" by code point)
    expect(await names('/api/categories', user.session)).toEqual(['丙', '乙', '甲'])
    const off = await req(admin.session, 'PATCH', `/api/admin/categories/${b.id}`, {
      active: false,
    })
    expect(off.status).toBe(200)
    expect(await names('/api/categories', user.session)).toEqual(['丙', '甲'])
    const all = await j(await req(admin.session, 'GET', '/api/admin/categories'))
    expect(all).toHaveLength(3)
    expect(all.find((c: { id: string }) => c.id === b.id)).toMatchObject({
      active: false,
      sort: 1,
      nameEn: '乙-en',
    })
  })

  test('partial patch keeps untouched fields; 404 and 400', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    const c = await j(
      await req(admin.session, 'POST', '/api/admin/categories', {
        nameZh: '甲',
        nameEn: 'A',
        sort: 5,
        active: false,
        descriptionEn: 'desc',
      }),
    )
    expect(c).toMatchObject({ sort: 5, active: false, descriptionEn: 'desc' })
    const p = await j(
      await req(admin.session, 'PATCH', `/api/admin/categories/${c.id}`, { nameEn: 'B' }),
    )
    expect(p).toMatchObject({
      nameEn: 'B',
      nameZh: '甲',
      sort: 5,
      active: false,
      descriptionEn: 'desc',
    })
    expect(
      (await req(admin.session, 'PATCH', '/api/admin/categories/nope', { nameEn: 'B' })).status,
    ).toBe(404)
    expect(
      (await req(admin.session, 'PATCH', `/api/admin/categories/${c.id}`, { nameEn: '' })).status,
    ).toBe(400)
    expect(
      (await req(admin.session, 'POST', '/api/admin/categories', { nameZh: 'x' })).status,
    ).toBe(400)
  })

  test('categories require auth; numbers are numbers', async () => {
    const { app, login, req } = await ctx()
    expect((await app.request('/api/categories')).status).toBe(401)
    const admin = await login('adm')
    await req(admin.session, 'POST', '/api/admin/categories', { nameZh: '甲', nameEn: 'A' })
    const [c] = await j(await req(admin.session, 'GET', '/api/categories'))
    expect(typeof c.sort).toBe('number')
    expect(typeof c.createdAt).toBe('number')
    expect(typeof c.active).toBe('boolean')
  })

  test('audit: category.create / category.update', async () => {
    const { login, req, db } = await ctx()
    const admin = await login('adm')
    const c = await j(
      await req(admin.session, 'POST', '/api/admin/categories', { nameZh: '甲', nameEn: 'A' }),
    )
    await req(admin.session, 'PATCH', `/api/admin/categories/${c.id}`, { sort: 3 })
    const rows = await db
      .selectFrom('auditLogs')
      .selectAll()
      .orderBy('createdAt')
      .orderBy('id')
      .execute()
    expect(rows.map((r) => r.action)).toEqual(['category.create', 'category.update'])
    for (const r of rows) {
      expect(r).toMatchObject({ actorId: admin.userId, targetType: 'category', targetId: c.id })
    }
  })

  test('out-of-range sort and oversized description → 400', async () => {
    const { login, req } = await ctx()
    const admin = await login('adm')
    const base = { nameZh: '甲', nameEn: 'A' }
    for (const extra of [{ sort: 2147483648 }, { descriptionZh: 'x'.repeat(501) }]) {
      expect(
        (await req(admin.session, 'POST', '/api/admin/categories', { ...base, ...extra })).status,
      ).toBe(400)
    }
    const created = await j(await req(admin.session, 'POST', '/api/admin/categories', base))
    for (const extra of [{ sort: -2147483649 }, { descriptionEn: 'x'.repeat(501) }]) {
      const r = await req(admin.session, 'PATCH', `/api/admin/categories/${created.id}`, extra)
      expect(r.status).toBe(400)
    }
  })
})
