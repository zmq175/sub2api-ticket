import { afterAll, describe, expect, test } from 'vitest'
import { notificationExcerpt } from '../src/domain/notify'
import { patchTicket, replyToTicket } from '../src/domain/tickets'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

test('excerpt strips Markdown markup and keeps 500 characters', () => {
  expect(
    notificationExcerpt('# Title\n\n**bold** and [link](https://evil.test) `code`\n\n- a\n- b'),
  ).toBe('Title\n\nbold and link code\n\na\nb')
  expect(notificationExcerpt('> quoted\n\n![alt](x.png) 1 < 2')).toBe('quoted\n\nalt 1 < 2')
  const long = notificationExcerpt('字'.repeat(600))
  expect([...long]).toHaveLength(501)
  expect(long.endsWith('…')).toBe(true)
})

describe.each(dialectsUnderTest())('notification events (%s)', (d) => {
  async function setup({ email = true }: { email?: boolean } = {}) {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const agent2 = await loginAs(c, { id: 13, email: 'a2@x.com', role: 'agent' })
    const categoryId = await seedCategory(c)
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const setEmail = async (value: Record<string, unknown>) => {
      const now = c.deps.now()
      const valueJson = JSON.stringify(value)
      await c.db
        .insertInto('settings')
        .values({ key: 'email', valueJson, updatedAt: now })
        .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt: now }))
        .execute()
    }
    if (email) {
      await setEmail({
        enabled: true,
        provider: 'smtp',
        fromName: 'Support',
        fromAddress: 'support@x.com',
        replyTo: '',
        smtp: { host: 'smtp.x.com', port: 465, secure: 'tls', username: '', passwordSealed: null },
        resendApiKeySealed: null,
      })
    }
    const create = async (s = user, extra: Record<string, unknown> = {}) => {
      const r = await req(s, 'POST', '/api/tickets', {
        subject: 'Help',
        categoryId,
        body: 'first',
        ...extra,
      })
      expect(r.status).toBe(201)
      c.advance(1000)
      return await j(r)
    }
    const reply = async (s: { session: string }, number: number, body: Record<string, unknown>) => {
      const r = await req(s, 'POST', `/api/tickets/${number}/messages`, body)
      expect(r.status).toBe(201)
      c.advance(1000)
      return await j(r)
    }
    const patch = async (s: { session: string }, number: number, body: Record<string, unknown>) => {
      const r = await req(s, 'PATCH', `/api/agent/tickets/${number}`, body)
      expect(r.status).toBe(200)
      c.advance(1000)
      return await j(r)
    }
    const setPrefs = async (s: { session: string }, body: Record<string, boolean>) => {
      const r = await req(s, 'PUT', '/api/me/notifications', body)
      expect(r.status).toBe(200)
    }
    const events = async () =>
      (
        await c.db
          .selectFrom('notificationEvents')
          .selectAll()
          .orderBy('createdAt')
          .orderBy('id')
          .execute()
      ).map((e) => ({
        ...e,
        createdAt: Number(e.createdAt),
        payload: e.payloadJson === null ? null : JSON.parse(e.payloadJson),
      }))
    /** Events written since `mark` (an index into `events()`), as `kind→recipient` pairs. */
    const pairs = async (from = 0) =>
      (await events()).slice(from).map((e) => `${e.kind}→${e.recipientId}`)
    const userRow = (id: string) =>
      c.db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    return {
      ...c,
      user,
      agent,
      agent2,
      categoryId,
      req,
      create,
      reply,
      patch,
      setPrefs,
      setEmail,
      events,
      pairs,
      userRow,
    }
  }

  test('internal notes never notify the requester', async () => {
    const c = await setup()
    const t = await c.create()
    const base = (await c.events()).length

    await c.reply(c.agent, t.number, { body: 'secret staff-only note', kind: 'internal' })
    expect(await c.pairs(base)).toEqual([])

    // an assignee-only patch notifies the new assignee, never the requester
    await c.patch(c.agent, t.number, { assigneeId: c.agent2.userId })
    expect(await c.pairs(base)).toEqual([`ticket_assigned→${c.agent2.userId}`])

    const pub = await c.reply(c.agent, t.number, { body: '**Hello** there' })
    const all = await c.events()
    const last = all.at(-1)
    expect(all.slice(base).filter((e) => e.recipientId === c.user.userId)).toHaveLength(1)
    expect(last).toMatchObject({
      kind: 'agent_replied',
      recipientId: c.user.userId,
      actorId: c.agent.userId,
      messageId: pub.message.id,
      ticketId: t.id,
    })
    expect(last?.payload).toMatchObject({
      messageId: pub.message.id,
      excerpt: 'Hello there',
      actorName: expect.any(String),
    })
    expect(JSON.stringify(all)).not.toContain('secret')
  })

  test('created notifies opted-in staff when unassigned', async () => {
    const c = await setup()
    await c.setPrefs(c.agent2, { newTicket: false })
    const t = await c.create(c.user, { body: 'please help' })
    const evs = await c.events()
    expect(evs.map((e) => `${e.kind}→${e.recipientId}`)).toEqual([
      `ticket_created→${c.agent.userId}`,
    ])
    expect(evs[0]).toMatchObject({ ticketId: t.id, actorId: c.user.userId })
    expect(evs[0]?.payload).toMatchObject({
      excerpt: 'please help',
      actorName: (await c.userRow(c.user.userId)).username,
      toStatus: 'open',
    })
    expect(evs[0]?.messageId).toBe(evs[0]?.payload.messageId)
  })

  test('inactive and emailless staff are skipped', async () => {
    const c = await setup()
    const agent3 = await loginAs(c, { id: 15, email: 'a3@x.com', role: 'agent' })
    await c.db.updateTable('users').set({ email: '' }).where('id', '=', c.agent2.userId).execute()
    await c.db
      .updateTable('users')
      .set({ status: 'disabled' })
      .where('id', '=', agent3.userId)
      .execute()
    await c.create()
    expect(await c.pairs()).toEqual([`ticket_created→${c.agent.userId}`])
  })

  test('user reply goes to the assignee, or to newTicket staff when unassigned', async () => {
    const c = await setup()
    const t = await c.create()
    let mark = (await c.events()).length
    await c.reply(c.user, t.number, { body: 'more info' })
    expect((await c.pairs(mark)).sort()).toEqual(
      [`user_replied→${c.agent.userId}`, `user_replied→${c.agent2.userId}`].sort(),
    )
    await c.patch(c.agent, t.number, { assigneeId: c.agent2.userId })
    mark = (await c.events()).length
    await c.reply(c.user, t.number, { body: 'still broken' })
    expect(await c.pairs(mark)).toEqual([`user_replied→${c.agent2.userId}`])
    const last = (await c.events()).at(-1)
    expect(last?.payload.excerpt).toBe('still broken')
    await c.setPrefs(c.agent2, { userReply: false })
    mark = (await c.events()).length
    await c.reply(c.user, t.number, { body: 'hello?' })
    expect(await c.pairs(mark)).toEqual([])
  })

  test('staff reply kind follows the next status and honours replies', async () => {
    const c = await setup()
    const t = await c.create()
    const mark = (await c.events()).length
    await c.reply(c.agent, t.number, { body: 'need logs', setStatus: 'waiting_user' })
    await c.reply(c.agent, t.number, { body: 'thanks', setStatus: 'in_progress' })
    await c.setPrefs(c.user, { replies: false })
    await c.reply(c.agent, t.number, { body: 'muted' })
    await c.reply(c.agent, t.number, { body: 'muted too', setStatus: 'waiting_user' })
    expect(await c.pairs(mark)).toEqual([
      `info_requested→${c.user.userId}`,
      `agent_replied→${c.user.userId}`,
    ])
    const evs = (await c.events()).slice(mark)
    expect(evs[0]?.payload).toMatchObject({ fromStatus: 'open', toStatus: 'waiting_user' })
  })

  test('assignment notifies the new assignee only', async () => {
    const c = await setup()
    const t = await c.create()
    const mark = (await c.events()).length
    await c.patch(c.agent, t.number, { assigneeId: c.agent2.userId, priority: 'high' })
    expect(await c.pairs(mark)).toEqual([`ticket_assigned→${c.agent2.userId}`])
    // other metadata changes and unassigning notify nobody
    await c.patch(c.agent, t.number, { priority: 'low', status: 'in_progress' })
    await c.patch(c.agent, t.number, { assigneeId: null })
    expect(await c.pairs(mark)).toHaveLength(1)
    // opted out of `assigned`
    await c.setPrefs(c.agent2, { assigned: false })
    await c.patch(c.agent, t.number, { assigneeId: c.agent2.userId })
    expect(await c.pairs(mark)).toHaveLength(1)
    const ev = (await c.events())[mark]
    expect(ev).toMatchObject({ actorId: c.agent.userId, messageId: null })
    expect(ev?.payload).toMatchObject({ actorName: expect.any(String) })
  })

  test('resolve via reply or patch notifies requester even when replies are off', async () => {
    const c = await setup()
    await c.setPrefs(c.user, { replies: false })
    const t = await c.create()
    let mark = (await c.events()).length
    await c.reply(c.agent, t.number, { body: 'fixed', setStatus: 'resolved' })
    expect(await c.pairs(mark)).toEqual([`ticket_resolved→${c.user.userId}`])
    expect((await c.events()).at(-1)?.payload).toMatchObject({
      excerpt: 'fixed',
      fromStatus: 'open',
      toStatus: 'resolved',
    })
    // a staff reply on an already-resolved ticket is a plain reply, not another resolution
    await c.reply(c.agent, t.number, { body: 'fyi' })
    expect(await c.pairs(mark)).toHaveLength(1)

    await c.reply(c.user, t.number, { body: 'not fixed' }) // reopens
    mark = (await c.events()).length
    await c.patch(c.agent, t.number, { status: 'resolved', assigneeId: c.agent2.userId })
    expect((await c.pairs(mark)).sort()).toEqual(
      [`ticket_assigned→${c.agent2.userId}`, `ticket_resolved→${c.user.userId}`].sort(),
    )
  })

  test('actor is never a recipient', async () => {
    const c = await setup()
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
    const t = await c.create(admin)
    expect((await c.pairs()).some((p) => p.endsWith(admin.userId))).toBe(false)
    expect((await c.pairs()).sort()).toEqual(
      [`ticket_created→${c.agent.userId}`, `ticket_created→${c.agent2.userId}`].sort(),
    )
    const mark = (await c.events()).length
    // assigning to oneself and resolving one's own ticket notify nobody
    await c.patch(admin, t.number, { assigneeId: admin.userId, status: 'resolved' })
    expect(await c.pairs(mark)).toEqual([])
  })

  test('no events when email is disabled', async () => {
    const c = await setup({ email: false })
    const t = await c.create()
    await c.reply(c.agent, t.number, { body: 'hi', setStatus: 'waiting_user' })
    await c.reply(c.user, t.number, { body: 'ok' })
    await c.patch(c.agent, t.number, { assigneeId: c.agent2.userId, status: 'resolved' })
    expect(await c.events()).toEqual([])
    // enabled without a sending method is still disabled
    await c.setEmail({ enabled: true, provider: null })
    await c.create()
    // configured but switched off
    await c.setEmail({ enabled: false, provider: 'smtp' })
    await c.create()
    expect(await c.events()).toEqual([])
  })

  test('losing a race writes no events', async () => {
    const c = await setup()
    const t = await c.create()
    const mark = (await c.events()).length
    const agentRow = await c.userRow(c.agent.userId)
    await expect(
      replyToTicket(
        c.deps,
        { user: agentRow, role: 'agent' },
        t.number,
        { body: 'late', attachmentIds: [], kind: 'public', setStatus: 'resolved' },
        {
          afterRead: async () => {
            expect((await c.req(c.user, 'POST', `/api/tickets/${t.number}/close`)).status).toBe(200)
          },
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'TICKET_CHANGED' })
    expect(await c.pairs(mark)).toEqual([])

    const t2 = await c.create()
    const mark2 = (await c.events()).length
    c.advance(10)
    await expect(
      patchTicket(
        c.deps,
        { user: agentRow, role: 'agent' },
        t2.number,
        { assigneeId: c.agent2.userId, status: 'resolved' },
        {
          afterRead: async () => {
            c.advance(5)
            const r = await c.req(c.agent2, 'PATCH', `/api/agent/tickets/${t2.number}`, {
              priority: 'low',
            })
            expect(r.status).toBe(200)
            c.advance(5)
          },
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'TICKET_CHANGED' })
    expect(await c.pairs(mark2)).toEqual([])
  })
  test('user reply with unreachable assignee falls back to newTicket staff', async () => {
    const c = await setup()
    const agent3 = await loginAs(c, { id: 15, email: 'a3@x.com', role: 'agent' })
    await c.setPrefs(agent3, { newTicket: false })
    const t = await c.create()
    await c.patch(c.agent, t.number, { assigneeId: c.agent2.userId })
    // the assignee was disabled in sub2api: the reply goes to newTicket staff instead
    await c.db
      .updateTable('users')
      .set({ status: 'disabled' })
      .where('id', '=', c.agent2.userId)
      .execute()
    let mark = (await c.events()).length
    await c.reply(c.user, t.number, { body: 'anyone?' })
    expect(await c.pairs(mark)).toEqual([`user_replied→${c.agent.userId}`])
    // the fallback mail names the reply like any other
    expect((await c.events()).at(-1)?.payload).toMatchObject({ excerpt: 'anyone?' })

    // no usable address is unreachable too
    await c.db
      .updateTable('users')
      .set({ status: 'active', email: '' })
      .where('id', '=', c.agent2.userId)
      .execute()
    mark = (await c.events()).length
    await c.reply(c.user, t.number, { body: 'hello?' })
    expect(await c.pairs(mark)).toEqual([`user_replied→${c.agent.userId}`])

    // a reachable assignee who opted out of userReply is not overridden
    await c.db
      .updateTable('users')
      .set({ email: 'a2@x.com' })
      .where('id', '=', c.agent2.userId)
      .execute()
    await c.setPrefs(c.agent2, { userReply: false })
    mark = (await c.events()).length
    await c.reply(c.user, t.number, { body: 'still there?' })
    expect(await c.pairs(mark)).toEqual([])
  })

  test('the fallback skips agents who cannot see the ticket under restricted visibility', async () => {
    const c = await setup()
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const t = await c.create()
    await c.patch(c.agent, t.number, { assigneeId: c.agent2.userId })
    await c.db
      .updateTable('users')
      .set({ status: 'disabled' })
      .where('id', '=', c.agent2.userId)
      .execute()
    const setVisibility = async (agentVisibility: string) =>
      expect(
        (await c.req(admin, 'PUT', '/api/admin/settings/workspace', { agentVisibility })).status,
      ).toBe(200)

    // Assigned to agent2: under "assigned and unassigned" only admins see it, so only they get
    // the mail (which quotes the user's message).
    await setVisibility('assigned_and_unassigned')
    let mark = (await c.events()).length
    await c.reply(c.user, t.number, { body: 'anyone?' })
    expect(await c.pairs(mark)).toEqual([`user_replied→${admin.userId}`])

    // Every agent sees every ticket: all newTicket staff get it.
    await setVisibility('all')
    mark = (await c.events()).length
    await c.reply(c.user, t.number, { body: 'hello?' })
    expect((await c.pairs(mark)).sort()).toEqual(
      [`user_replied→${admin.userId}`, `user_replied→${c.agent.userId}`].sort(),
    )
  })

  test('info_requested only on transition into waiting_user', async () => {
    const c = await setup()
    const t = await c.create()
    const mark = (await c.events()).length
    await c.reply(c.agent, t.number, { body: 'need logs', setStatus: 'waiting_user' })
    await c.reply(c.agent, t.number, { body: 'also the time', setStatus: 'waiting_user' })
    await c.reply(c.agent, t.number, { body: 'and the model' })
    expect(await c.pairs(mark)).toEqual([
      `info_requested→${c.user.userId}`,
      `agent_replied→${c.user.userId}`,
      `agent_replied→${c.user.userId}`,
    ])
  })

  test('staff requester can turn off replies', async () => {
    const c = await setup()
    const t = await c.create(c.agent2)
    let mark = (await c.events()).length
    await c.reply(c.agent, t.number, { body: 'looking into it' })
    expect(await c.pairs(mark)).toEqual([`agent_replied→${c.agent2.userId}`])

    const r = await c.req(c.agent2, 'PUT', '/api/me/notifications', { replies: false })
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({
      newTicket: true,
      assigned: true,
      userReply: true,
      replies: false,
      slaWarning: true,
    })
    mark = (await c.events()).length
    await c.reply(c.agent, t.number, { body: 'any news?' })
    expect(await c.pairs(mark)).toEqual([])
  })

  test('reopen notifies like a user reply', async () => {
    const c = await setup()
    const t = await c.create()
    await c.reply(c.agent, t.number, { body: 'fixed', setStatus: 'resolved' })
    let mark = (await c.events()).length
    const reopen = async () => {
      const r = await c.req(c.user, 'POST', `/api/tickets/${t.number}/reopen`)
      expect(r.status).toBe(200)
      c.advance(1000)
    }
    // unassigned: newTicket staff
    await reopen()
    expect((await c.pairs(mark)).sort()).toEqual(
      [`user_replied→${c.agent.userId}`, `user_replied→${c.agent2.userId}`].sort(),
    )
    const ev = (await c.events()).at(-1)
    expect(ev).toMatchObject({ actorId: c.user.userId, messageId: null, ticketId: t.id })
    expect(ev?.payload).toMatchObject({
      reopened: true,
      excerpt: null,
      fromStatus: 'resolved',
      toStatus: 'open',
    })

    // assigned: the assignee only
    await c.patch(c.agent, t.number, { assigneeId: c.agent2.userId, status: 'resolved' })
    mark = (await c.events()).length
    await reopen()
    expect(await c.pairs(mark)).toEqual([`user_replied→${c.agent2.userId}`])
  })
})
