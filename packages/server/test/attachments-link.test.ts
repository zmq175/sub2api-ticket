import { afterAll, describe, expect, test } from 'vitest'
import { replyToTicket } from '../src/domain/tickets'
import { createMemoryStore } from '../src/storage/memory'
import { makePng } from './attachment-fixtures'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

const MiB = 1024 * 1024
// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

describe.each(dialectsUnderTest())('attachment linking (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d, storage: createMemoryStore() })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const other = await loginAs(c, { id: 11, email: 'o@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 13, email: 'admin@x.com', role: 'admin' })
    const categoryId = await seedCategory(c)
    const auth = (s: { session: string }) => ({
      authorization: `Bearer ${s.session}`,
      'content-type': 'application/json',
    })
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: auth(s),
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    let pad = 0
    const upload = async (s: { session: string }) => {
      const r = await c.app.request('/api/attachments', {
        method: 'POST',
        headers: { authorization: `Bearer ${s.session}` },
        body: makePng(pad++) as BodyInit,
      })
      expect(r.status).toBe(201)
      return (await j(r)) as { id: string; url: string }
    }
    const create = (s: { session: string }, attachmentIds: string[]) =>
      req(s, 'POST', '/api/tickets', { subject: 'Help', categoryId, body: 'first', attachmentIds })
    const open = async (s = user, attachmentIds: string[] = []) => {
      const r = await create(s, attachmentIds)
      expect(r.status).toBe(201)
      return await j(r)
    }
    const row = (id: string) =>
      c.db.selectFrom('attachments').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    return { ...c, user, other, agent, admin, req, upload, create, open, row }
  }

  test('create ticket with attachments shows them on first message', async () => {
    const c = await setup()
    const a = await c.upload(c.user)
    c.advance(1000)
    const b = await c.upload(c.user)
    const t = await c.open(c.user, [b.id, a.id])
    const d1 = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    expect(d1.messages[0].attachments.map((x: { id: string }) => x.id)).toEqual([a.id, b.id])
    const url = d1.messages[0].attachments[0].url
    expect((await c.app.request(url)).status).toBe(200)
    expect(await c.row(a.id)).toMatchObject({ ticketId: t.id, uploaderId: c.user.userId })
    expect((await c.row(a.id)).messageId).toBe(d1.messages[0].id)
  })

  test('reply with only images is allowed', async () => {
    const c = await setup()
    const t = await c.open()
    const a = await c.upload(c.user)
    const ok = await c.req(c.user, 'POST', `/api/tickets/${t.number}/messages`, {
      body: '',
      attachmentIds: [a.id],
    })
    expect(ok.status).toBe(201)
    const m = (await j(ok)).message
    expect(m.attachments).toHaveLength(1)
    expect(m.attachments[0].id).toBe(a.id)
    const bad = await c.req(c.user, 'POST', `/api/tickets/${t.number}/messages`, { body: '' })
    expect(bad.status).toBe(400)
    expect((await j(bad)).error.code).toBe('VALIDATION_FAILED')
  })

  test("cannot attach another user's upload", async () => {
    const c = await setup()
    const t = await c.open()
    const a = await c.upload(c.user)
    const r = await c.req(c.other, 'POST', '/api/tickets', {
      subject: 's',
      categoryId: t.categoryId,
      body: 'b',
      attachmentIds: [a.id],
    })
    expect(r.status).toBe(422)
    expect((await j(r)).error.code).toBe('ATTACHMENT_INVALID')
    const otherTicket = await c.open(c.other)
    const r2 = await c.req(c.other, 'POST', `/api/tickets/${otherTicket.number}/messages`, {
      body: 'x',
      attachmentIds: [a.id],
    })
    expect(r2.status).toBe(422)
    expect((await j(r2)).error.code).toBe('ATTACHMENT_INVALID')
    const msgs = await c.db.selectFrom('messages').select('id').execute()
    expect(msgs).toHaveLength(2) // the two ticket first messages only
    expect((await c.row(a.id)).messageId).toBeNull()
  })

  test('unknown id is ATTACHMENT_INVALID', async () => {
    const c = await setup()
    const r = await c.create(c.user, ['018f0000-0000-7000-8000-000000000000'])
    expect(r.status).toBe(422)
    expect((await j(r)).error.code).toBe('ATTACHMENT_INVALID')
  })

  test('cannot reuse an attachment', async () => {
    const c = await setup()
    const a = await c.upload(c.user)
    const t = await c.open(c.user, [a.id])
    const r = await c.req(c.user, 'POST', `/api/tickets/${t.number}/messages`, {
      body: 'again',
      attachmentIds: [a.id],
    })
    expect(r.status).toBe(422)
    expect((await j(r)).error.code).toBe('ATTACHMENT_INVALID')
    expect((await c.create(c.user, [a.id])).status).toBe(422)
  })

  test('duplicate ids in one request count once', async () => {
    const c = await setup()
    const a = await c.upload(c.user)
    const t = await c.open(c.user, [a.id, a.id])
    const d1 = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    expect(d1.messages[0].attachments).toHaveLength(1)
  })

  test('too many attachments', async () => {
    const c = await setup()
    const put = await c.req(c.admin, 'PUT', '/api/admin/settings/attachments', {
      maxBytes: 10 * MiB,
      maxPerMessage: 2,
      dailyBytesPerUser: 100 * MiB,
      clientCompression: true,
    })
    expect(put.status).toBe(200)
    const ids = [
      (await c.upload(c.user)).id,
      (await c.upload(c.user)).id,
      (await c.upload(c.user)).id,
    ]
    const r = await c.create(c.user, ids)
    expect(r.status).toBe(422)
    expect((await j(r)).error.code).toBe('TOO_MANY_ATTACHMENTS')
    const t = await c.open()
    const r2 = await c.req(c.user, 'POST', `/api/tickets/${t.number}/messages`, {
      body: 'x',
      attachmentIds: ids,
    })
    expect(r2.status).toBe(422)
    expect((await j(r2)).error.code).toBe('TOO_MANY_ATTACHMENTS')
    expect(await c.db.selectFrom('messages').select('id').execute()).toHaveLength(1)
  })

  test('internal note images are hidden from the requester', async () => {
    const c = await setup()
    const t = await c.open()
    const a = await c.upload(c.agent)
    const r = await c.req(c.agent, 'POST', `/api/tickets/${t.number}/messages`, {
      body: 'note',
      kind: 'internal',
      attachmentIds: [a.id],
    })
    expect(r.status).toBe(201)
    const userView = await (await c.req(c.user, 'GET', `/api/tickets/${t.number}`)).text()
    expect(userView).not.toContain(a.id)
    expect(userView).not.toContain('/api/files/')
    const agentView = await j(await c.req(c.agent, 'GET', `/api/tickets/${t.number}`))
    const note = agentView.messages.find((m: { kind: string }) => m.kind === 'internal')
    expect(note.attachments.map((x: { id: string }) => x.id)).toEqual([a.id])
  })

  test('no link when guarded message insert loses the race', async () => {
    const c = await setup()
    const t = await c.open()
    const a = await c.upload(c.agent)
    const agentUser = await c.db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', c.agent.userId)
      .executeTakeFirstOrThrow()
    await expect(
      replyToTicket(
        c.deps,
        { user: agentUser, role: 'agent' },
        t.number,
        { body: 'late', attachmentIds: [a.id], kind: 'public' },
        {
          afterRead: async () => {
            expect((await c.req(c.user, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(200)
          },
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'TICKET_CHANGED' })
    const r = await c.row(a.id)
    expect(r.messageId).toBeNull()
    expect(r.ticketId).toBeNull()
    expect(r.linkedAt).toBeNull()
  })

  test('attachments survive closed ticket view', async () => {
    const c = await setup()
    const a = await c.upload(c.user)
    const t = await c.open(c.user, [a.id])
    expect((await c.req(c.user, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(200)
    const d1 = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    expect(d1.messages[0].attachments[0].id).toBe(a.id)
    expect((await c.app.request(d1.messages[0].attachments[0].url)).status).toBe(200)
  })

  test('replying to a closed ticket with attachments does not link them', async () => {
    const c = await setup()
    const t = await c.open()
    await c.req(c.user, 'POST', `/api/tickets/${t.number}/close`)
    const a = await c.upload(c.user)
    const r = await c.req(c.user, 'POST', `/api/tickets/${t.number}/messages`, {
      body: 'x',
      attachmentIds: [a.id],
    })
    expect(r.status).toBe(409)
    expect((await j(r)).error.code).toBe('INVALID_TRANSITION')
    expect((await c.row(a.id)).messageId).toBeNull()
  })

  test('messages without attachments have empty array', async () => {
    const c = await setup()
    const t = await c.open()
    const r = await c.req(c.agent, 'POST', `/api/tickets/${t.number}/messages`, { body: 'hi' })
    expect((await j(r)).message.attachments).toEqual([])
    const d1 = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    for (const m of d1.messages) expect(m.attachments).toEqual([])
  })

  test('more than 50 messages with attachments are all returned', async () => {
    const c = await setup()
    const t = await c.open()
    for (let i = 0; i < 52; i++) {
      c.advance(1)
      const a = await c.upload(c.user)
      c.advance(1)
      const r = await c.req(c.user, 'POST', `/api/tickets/${t.number}/messages`, {
        body: 'x',
        attachmentIds: [a.id],
      })
      expect(r.status).toBe(201)
    }
    const d1 = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    const withAtt = d1.messages.filter(
      (m: { attachments: unknown[] }) => m.attachments.length === 1,
    )
    expect(withAtt).toHaveLength(52)
  })
})
