import { afterAll, describe, expect, test } from 'vitest'
import { autoClose, autoResolve, slaWarnings } from '../src/domain/automation'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

describe.each(dialectsUnderTest())('automation (%s)', (d) => {
  async function setup({ email = true }: { email?: boolean } = {}) {
    const c = await createTestContext({ dialect: d })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const a = await loginAs(c, { id: 21, email: 'a@x.com', role: 'agent' })
    const b = await loginAs(c, { id: 22, email: 'b@x.com', role: 'agent' })
    const c3 = await loginAs(c, { id: 23, email: 'c@x.com', role: 'agent' })
    const categoryId = await seedCategory(c)
    // Many tickets from one requester, days apart: lift the hourly and open-ticket limits.
    await c.db
      .insertInto('settings')
      .values({
        key: 'limits',
        valueJson: JSON.stringify({ ticketsPerHour: 100, maxOpenTickets: 100 }),
        updatedAt: c.deps.now(),
      })
      .execute()
    const people = [
      [admin, 1],
      [user, 10],
      [a, 21],
      [b, 22],
      [c3, 23],
    ] as const
    /** Sessions last 12 hours: sign everyone in again after a jump of days. */
    const advanceDays = async (ms: number) => {
      c.advance(ms)
      for (const [s, id] of people) {
        const r = await c.app.request('/api/auth/exchange', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: `tok-${id}` }),
        })
        expect(r.status).toBe(200)
        s.session = (await j(r)).session
      }
    }
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    if (email) {
      const now = c.deps.now()
      await c.db
        .insertInto('settings')
        .values({
          key: 'email',
          valueJson: JSON.stringify({
            enabled: true,
            provider: 'smtp',
            fromName: 'Support',
            fromAddress: 'support@x.com',
            replyTo: '',
            smtp: { host: 'smtp.x.com', port: 465, secure: 'tls', username: '' },
          }),
          updatedAt: now,
        })
        .execute()
    }
    const setAutomation = async (patch: Record<string, unknown>) => {
      const r = await req(admin, 'PUT', '/api/admin/settings/automation', {
        autoResolveDays: 7,
        autoCloseDays: 7,
        autoAssign: 'none',
        ...patch,
      })
      expect(r.status).toBe(200)
    }
    const create = async (priority = 'normal') => {
      const r = await req(user, 'POST', '/api/tickets', {
        subject: 'Help',
        categoryId,
        body: 'first',
        priority,
      })
      expect(r.status).toBe(201)
      c.advance(1000)
      return (await j(r)) as {
        id: string
        number: number
        assignee: { id: string } | null
      }
    }
    const reply = async (s: { session: string }, n: number, body: Record<string, unknown> = {}) => {
      const r = await req(s, 'POST', `/api/tickets/${n}/messages`, { body: 'hi', ...body })
      expect(r.status).toBe(201)
      c.advance(1000)
    }
    const patch = async (n: number, body: Record<string, unknown>) => {
      const r = await req(admin, 'PATCH', `/api/agent/tickets/${n}`, body)
      expect(r.status).toBe(200)
      c.advance(1000)
    }
    const memberId = async (userId: string) =>
      (
        await c.db
          .selectFrom('teamMembers')
          .select('id')
          .where('userId', '=', userId)
          .executeTakeFirstOrThrow()
      ).id
    const setActive = async (userId: string, active: boolean) => {
      const r = await req(admin, 'PATCH', `/api/admin/team/${await memberId(userId)}`, { active })
      expect(r.status).toBe(200)
    }
    const setPrefs = async (s: { session: string }, body: Record<string, boolean>) => {
      expect((await req(s, 'PUT', '/api/me/notifications', body)).status).toBe(200)
    }
    const row = (id: string) =>
      c.db.selectFrom('tickets').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    const num = (v: number | string | null) => (v === null ? null : Number(v))
    const events = async () =>
      (
        await c.db
          .selectFrom('notificationEvents')
          .selectAll()
          .orderBy('createdAt')
          .orderBy('id')
          .execute()
      ).map((e) => ({ ...e, payload: e.payloadJson ? JSON.parse(e.payloadJson) : null }))
    const pairs = async (from = 0) =>
      (await events()).slice(from).map((e) => `${e.kind}→${e.recipientId}`)
    const timeline = async (ticketId: string) =>
      (
        await c.db
          .selectFrom('messages')
          .selectAll()
          .where('ticketId', '=', ticketId)
          .where('kind', '=', 'event')
          .orderBy('createdAt')
          .orderBy('id')
          .execute()
      ).map((m) => ({ authorId: m.authorId, event: JSON.parse(m.eventJson ?? 'null') }))
    return {
      ...c,
      admin,
      user,
      a,
      b,
      c3,
      categoryId,
      req,
      advanceDays,
      setAutomation,
      create,
      reply,
      patch,
      setActive,
      setPrefs,
      row,
      num,
      events,
      pairs,
      timeline,
    }
  }

  // ------------------------------------------------------------------ assignment

  test('category default assignee wins over round robin; a deactivated default falls back', async () => {
    const c = await setup()
    await c.setAutomation({ autoAssign: 'round_robin' })
    const r = await c.req(c.admin, 'PATCH', `/api/admin/categories/${c.categoryId}`, {
      defaultAssigneeId: c.c3.userId,
    })
    expect(r.status).toBe(200)
    expect((await j(r)).defaultAssigneeId).toBe(c.c3.userId)

    expect((await c.create()).assignee?.id).toBe(c.c3.userId)
    expect((await c.create()).assignee?.id).toBe(c.c3.userId)

    await c.setActive(c.c3.userId, false)
    expect((await c.create()).assignee?.id).toBe(c.a.userId)
    expect((await c.create()).assignee?.id).toBe(c.b.userId)
  })

  test('the category default applies even while round robin is off', async () => {
    const c = await setup()
    expect((await c.create()).assignee).toBeNull()
    await c.req(c.admin, 'PATCH', `/api/admin/categories/${c.categoryId}`, {
      defaultAssigneeId: c.b.userId,
    })
    expect((await c.create()).assignee?.id).toBe(c.b.userId)
    await c.setActive(c.b.userId, false)
    expect((await c.create()).assignee).toBeNull()
  })

  test('round robin rotates among active agents by last_assigned_at', async () => {
    const c = await setup()
    await c.setAutomation({ autoAssign: 'round_robin' })
    const order: (string | undefined)[] = []
    for (let i = 0; i < 4; i++) order.push((await c.create()).assignee?.id)
    expect(order).toEqual([c.a.userId, c.b.userId, c.c3.userId, c.a.userId])
    const t = await c.create()
    expect(t.assignee?.id).toBe(c.b.userId)
    // created assigned, still open until an agent answers
    expect((await c.row(t.id)).status).toBe('open')

    await c.setActive(c.b.userId, false)
    expect((await c.create()).assignee?.id).toBe(c.c3.userId)
    expect((await c.create()).assignee?.id).toBe(c.a.userId)
    expect((await c.create()).assignee?.id).toBe(c.c3.userId)

    // no active agents (admins are not in the rotation): nobody is assigned
    for (const u of [c.a, c.c3]) await c.setActive(u.userId, false)
    expect((await c.create()).assignee).toBeNull()
  })

  test('auto-assigned ticket notifies the assignee with kind assigned', async () => {
    const c = await setup()
    await c.setAutomation({ autoAssign: 'round_robin' })
    const t = await c.create()
    const evs = await c.events()
    expect(evs.map((e) => `${e.kind}→${e.recipientId}`)).toEqual([`ticket_assigned→${c.a.userId}`])
    expect(evs[0]).toMatchObject({ ticketId: t.id, actorId: c.user.userId })
    // assigned by the system, not by the requester (the mail names the system as actor)
    expect(evs[0]?.payload).toMatchObject({ autoAssigned: true, toStatus: 'open' })
    // the timeline shows how the ticket got its assignee: a system event
    expect(await c.timeline(t.id)).toEqual([
      {
        authorId: null,
        event: { type: 'assignee', from: null, to: { id: c.a.userId, username: 'a' } },
      },
    ])

    // opted out of `assigned`: nobody hears about it
    await c.setPrefs(c.b, { assigned: false })
    const mark = evs.length
    expect((await c.create()).assignee?.id).toBe(c.b.userId)
    expect(await c.pairs(mark)).toEqual([])
  })

  test('an unreachable auto-assignee: newTicket staff get the new-ticket mail instead', async () => {
    const c = await setup()
    await c.setAutomation({ autoAssign: 'round_robin' })
    await c.setPrefs(c.b, { newTicket: false })
    // A is next in the rotation but has no usable address
    await c.db.updateTable('users').set({ email: '' }).where('id', '=', c.a.userId).execute()
    const t = await c.create()
    expect(t.assignee?.id).toBe(c.a.userId)
    expect((await c.pairs()).sort()).toEqual(
      [`ticket_created→${c.c3.userId}`, `ticket_created→${c.admin.userId}`].sort(),
    )
    expect((await c.events())[0]?.payload).toMatchObject({ excerpt: 'first', actorName: 'u' })
  })

  test('a default assignee must be an active agent (422 INVALID_ASSIGNEE) and can be cleared', async () => {
    const c = await setup()
    const bad = async (id: string) => {
      const r = await c.req(c.admin, 'PATCH', `/api/admin/categories/${c.categoryId}`, {
        defaultAssigneeId: id,
      })
      expect(r.status).toBe(422)
      expect((await j(r)).error.code).toBe('INVALID_ASSIGNEE')
    }
    await bad(c.user.userId)
    await bad('no-such-user')
    await c.setActive(c.b.userId, false)
    await bad(c.b.userId)

    const created = await c.req(c.admin, 'POST', '/api/admin/categories', {
      nameZh: '技术',
      nameEn: 'Tech',
      defaultAssigneeId: c.a.userId,
    })
    expect(created.status).toBe(201)
    const cat = await j(created)
    expect(cat.defaultAssigneeId).toBe(c.a.userId)
    const posted = await c.req(c.admin, 'POST', '/api/admin/categories', {
      nameZh: '其他',
      nameEn: 'Other',
      defaultAssigneeId: c.user.userId,
    })
    expect(posted.status).toBe(422)
    expect((await j(posted)).error.code).toBe('INVALID_ASSIGNEE')

    const cleared = await c.req(c.admin, 'PATCH', `/api/admin/categories/${cat.id}`, {
      defaultAssigneeId: null,
    })
    expect((await j(cleared)).defaultAssigneeId).toBeNull()
    const list = await j(await c.req(c.admin, 'GET', '/api/admin/categories'))
    expect(list.find((x: { id: string }) => x.id === c.categoryId).defaultAssigneeId).toBeNull()
  })

  // ------------------------------------------------------------------ auto-resolve / close

  test('waiting_user for 7 days is auto-resolved with an event and a ticket_resolved notification', async () => {
    const c = await setup()
    const t = await c.create()
    await c.reply(c.a, t.number, { setStatus: 'waiting_user' })
    const mark = (await c.events()).length
    const waitingSince = c.num((await c.row(t.id)).statusChangedAt) as number

    await c.advanceDays(waitingSince + 7 * DAY - c.deps.now() - 1)
    expect(await autoResolve(c.deps)).toEqual({ processed: 0 })
    expect((await c.row(t.id)).status).toBe('waiting_user')

    c.advance(1)
    const now = c.deps.now()
    expect(await autoResolve(c.deps)).toEqual({ processed: 1 })
    const r = await c.row(t.id)
    expect(r.status).toBe('resolved')
    expect(c.num(r.resolvedAt)).toBe(now)
    expect(c.num(r.statusChangedAt)).toBe(now)
    expect(c.num(r.slaPausedAt)).toBeNull()
    expect((await c.timeline(t.id)).at(-1)).toEqual({
      authorId: null,
      event: { type: 'status', from: 'waiting_user', to: 'resolved' },
    })
    expect(await c.pairs(mark)).toEqual([`ticket_resolved→${c.user.userId}`])
    expect((await c.events()).at(-1)).toMatchObject({ actorId: null })
    expect((await c.events()).at(-1)?.payload).toMatchObject({
      actorName: '',
      fromStatus: 'waiting_user',
      toStatus: 'resolved',
    })

    // nothing left to do
    expect(await autoResolve(c.deps)).toEqual({ processed: 0 })
  })

  test('autoResolveDays = 0 turns auto-resolve off; limit caps one run', async () => {
    const c = await setup()
    await c.setAutomation({ autoResolveDays: 0 })
    const t1 = await c.create()
    const t2 = await c.create()
    await c.reply(c.a, t1.number, { setStatus: 'waiting_user' })
    await c.reply(c.a, t2.number, { setStatus: 'waiting_user' })
    await c.advanceDays(90 * DAY)
    expect(await autoResolve(c.deps)).toEqual({ processed: 0 })

    await c.setAutomation({ autoResolveDays: 1 })
    expect(await autoResolve(c.deps, { limit: 1 })).toEqual({ processed: 1 })
    expect((await c.row(t1.id)).status).toBe('resolved')
    expect((await c.row(t2.id)).status).toBe('waiting_user')
    expect(await autoResolve(c.deps, { limit: 1 })).toEqual({ processed: 1 })
    expect((await c.row(t2.id)).status).toBe('resolved')
  })

  test('resolved for 7 days is auto-closed without mail', async () => {
    const c = await setup()
    const t = await c.create()
    await c.patch(t.number, { status: 'resolved' })
    const mark = (await c.events()).length
    await c.advanceDays(7 * DAY - 2000)
    expect(await autoClose(c.deps)).toEqual({ processed: 0 })
    c.advance(1000)
    const now = c.deps.now()
    expect(await autoClose(c.deps)).toEqual({ processed: 1 })
    const r = await c.row(t.id)
    expect(r.status).toBe('closed')
    expect(c.num(r.closedAt)).toBe(now)
    expect(c.num(r.statusChangedAt)).toBe(now)
    expect((await c.timeline(t.id)).at(-1)).toEqual({
      authorId: null,
      event: { type: 'status', from: 'resolved', to: 'closed' },
    })
    expect(await c.pairs(mark)).toEqual([])

    // a reopened-and-re-resolved ticket counts from its latest resolution
    const t2 = await c.create()
    await c.patch(t2.number, { status: 'resolved' })
    await c.advanceDays(6 * DAY)
    expect((await c.req(c.user, 'POST', `/api/tickets/${t2.number}/reopen`)).status).toBe(200)
    await c.patch(t2.number, { status: 'resolved' })
    await c.advanceDays(2 * DAY)
    expect(await autoClose(c.deps)).toEqual({ processed: 0 })

    await c.setAutomation({ autoCloseDays: 0 })
    await c.advanceDays(90 * DAY)
    expect(await autoClose(c.deps)).toEqual({ processed: 0 })
    expect((await c.row(t2.id)).status).toBe('resolved')
  })

  test('user reply racing auto-resolve wins', async () => {
    const c = await setup()
    const t = await c.create()
    await c.reply(c.a, t.number, { setStatus: 'waiting_user' })
    await c.advanceDays(8 * DAY)
    const mark = (await c.events()).length
    const res = await autoResolve(c.deps, {
      hooks: { afterRead: () => c.reply(c.user, t.number, { body: 'still broken' }) },
    })
    expect(res).toEqual({ processed: 0 })
    expect((await c.row(t.id)).status).toBe('open')
    expect((await c.timeline(t.id)).some((e) => e.event.to === 'resolved')).toBe(false)
    expect((await c.pairs(mark)).some((p) => p.startsWith('ticket_resolved'))).toBe(false)

    // back to waiting_user in between: the status matches, but status_changed_at does not
    await c.reply(c.a, t.number, { setStatus: 'waiting_user' })
    await c.advanceDays(8 * DAY)
    const res2 = await autoResolve(c.deps, {
      hooks: {
        afterRead: async () => {
          await c.reply(c.user, t.number, { body: 'one more thing' })
          await c.reply(c.a, t.number, { setStatus: 'waiting_user' })
        },
      },
    })
    expect(res2).toEqual({ processed: 0 })
    expect((await c.row(t.id)).status).toBe('waiting_user')
    expect((await c.timeline(t.id)).some((e) => e.event.to === 'resolved')).toBe(false)
  })

  // ------------------------------------------------------------------ SLA warnings

  test('ticket entering the 60-minute window warns the assignee once', async () => {
    const c = await setup()
    const t = await c.create() // normal: first response due after 480 minutes
    await c.patch(t.number, { assigneeId: c.a.userId })
    const due = c.num((await c.row(t.id)).firstResponseDueAt) as number
    const mark = (await c.events()).length

    c.advance(due - HOUR - c.deps.now() - MIN)
    expect(await slaWarnings(c.deps)).toEqual({ processed: 0 })
    c.advance(2 * MIN)
    const now = c.deps.now()
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
    expect(await c.pairs(mark)).toEqual([`sla_warning→${c.a.userId}`])
    expect((await c.events()).at(-1)).toMatchObject({ actorId: null, messageId: null })
    expect((await c.events()).at(-1)?.payload).toMatchObject({
      actorName: '',
      sla: { target: 'first_response', overdue: false },
    })
    expect(c.num((await c.row(t.id)).slaWarnedAt)).toBe(now)

    // once: neither the next run nor going overdue warns again
    expect(await slaWarnings(c.deps)).toEqual({ processed: 0 })
    c.advance(2 * HOUR)
    expect(await slaWarnings(c.deps)).toEqual({ processed: 0 })
    expect(await c.pairs(mark)).toHaveLength(1)

    // a priority change recomputes the deadlines and re-arms the warning
    await c.patch(t.number, { priority: 'high' }) // 240 minutes from creation: already overdue
    expect(c.num((await c.row(t.id)).slaWarnedAt)).toBeNull()
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
    expect((await c.events()).at(-1)?.payload.sla).toEqual({
      target: 'first_response',
      overdue: true,
    })
  })

  test('the first response re-arms the warning for the resolution deadline', async () => {
    const c = await setup()
    const t = await c.create('urgent') // first response in 60 minutes, resolution in 480
    await c.patch(t.number, { assigneeId: c.a.userId })
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
    expect((await c.events()).at(-1)?.payload.sla).toEqual({
      target: 'first_response',
      overdue: false,
    })
    // an internal note is not a first response: still warned
    await c.reply(c.a, t.number, { kind: 'internal' })
    expect(c.num((await c.row(t.id)).slaWarnedAt)).not.toBeNull()
    await c.reply(c.a, t.number) // public reply: the first response
    expect(c.num((await c.row(t.id)).slaWarnedAt)).toBeNull()
    // the resolution deadline is hours away: nothing yet
    expect(await slaWarnings(c.deps)).toEqual({ processed: 0 })
    const due = c.num((await c.row(t.id)).resolveDueAt) as number
    c.advance(due - HOUR - c.deps.now() + MIN)
    const mark = (await c.events()).length
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
    expect(await c.pairs(mark)).toEqual([`sla_warning→${c.a.userId}`])
    expect((await c.events()).at(-1)?.payload.sla).toEqual({ target: 'resolution', overdue: false })
    // a later reply does not re-arm it again
    await c.reply(c.a, t.number)
    expect(c.num((await c.row(t.id)).slaWarnedAt)).not.toBeNull()
  })

  test('unassigned warnings go to newTicket staff; slaWarning=false opts out', async () => {
    const c = await setup()
    await c.setPrefs(c.b, { newTicket: false })
    await c.setPrefs(c.c3, { slaWarning: false })
    const t = await c.create('urgent') // first response due in 60 minutes: inside the window
    const mark = (await c.events()).length
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
    expect((await c.pairs(mark)).sort()).toEqual(
      [`sla_warning→${c.a.userId}`, `sla_warning→${c.admin.userId}`].sort(),
    )

    // an assignee who switched slaWarning off gets nothing (and nobody else is told)
    await c.setPrefs(c.a, { slaWarning: false })
    const t2 = await c.create('urgent')
    await c.patch(t2.number, { assigneeId: c.a.userId })
    const mark2 = (await c.events()).length
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
    expect(await c.pairs(mark2)).toEqual([])
    expect(c.num((await c.row(t2.id)).slaWarnedAt)).not.toBeNull()
    expect(c.num((await c.row(t.id)).slaWarnedAt)).not.toBeNull()
  })

  test('waiting, resolved and SLA-less tickets are never warned', async () => {
    const c = await setup()
    const waiting = await c.create('urgent')
    await c.reply(c.a, waiting.number, { setStatus: 'waiting_user' })
    const resolved = await c.create('urgent')
    await c.patch(resolved.number, { status: 'resolved' })
    const none = await c.create('urgent')
    await c.db
      .updateTable('tickets')
      .set({ firstResponseDueAt: null, resolveDueAt: null })
      .where('id', '=', none.id)
      .execute()
    await c.advanceDays(DAY)
    expect(await slaWarnings(c.deps)).toEqual({ processed: 0 })
  })

  test('resuming from waiting_user recomputes the resolve due and re-arms the warning', async () => {
    const c = await setup()
    const t = await c.create()
    await c.patch(t.number, { assigneeId: c.a.userId })
    await c.reply(c.a, t.number) // first response given: only the resolve deadline is left
    const due = c.num((await c.row(t.id)).resolveDueAt) as number
    await c.advanceDays(due - HOUR - c.deps.now() + MIN)
    const mark = (await c.events()).length
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
    expect((await c.events()).at(-1)?.payload.sla).toEqual({
      target: 'resolution',
      overdue: false,
    })
    expect(await c.pairs(mark)).toEqual([`sla_warning→${c.a.userId}`])

    await c.reply(c.a, t.number, { setStatus: 'waiting_user' })
    c.advance(3 * HOUR)
    await c.reply(c.user, t.number)
    const r = await c.row(t.id)
    // the pause pushed the deadline out by the paused time
    expect(c.num(r.resolveDueAt)).toBeGreaterThan(due + 2 * HOUR)
    expect(c.num(r.slaWarnedAt)).toBeNull()
    // the time left is what it was when the pause began (inside the window): warned again
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
  })
})
