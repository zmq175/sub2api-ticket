import { ReplyBody } from '@sub2api-ticket/shared'
import { afterAll, describe, expect, test } from 'vitest'
import { replyToTicket } from '../src/domain/tickets'
import { getUserById } from '../src/domain/users'
import { closeAll, createTestContext, dialectsUnderTest, loginAs, seedCategory } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const MIN = 60_000
const HOUR = 60 * MIN

const SLA_DEFAULTS = {
  enabled: true,
  targets: {
    urgent: { firstResponseMinutes: 60, resolveMinutes: 480 },
    high: { firstResponseMinutes: 240, resolveMinutes: 1440 },
    normal: { firstResponseMinutes: 480, resolveMinutes: 2880 },
    low: { firstResponseMinutes: 1440, resolveMinutes: 5760 },
  },
  businessHours: { mode: '24x7' },
}

describe.each(dialectsUnderTest())('SLA on tickets (%s)', (d) => {
  async function setup(startAt?: number) {
    const c = await createTestContext({ dialect: d })
    if (startAt !== undefined) c.advance(startAt - c.deps.now())
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const categoryId = await seedCategory(c)
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const create = async (priority = 'normal') => {
      const r = await req(user, 'POST', '/api/tickets', {
        subject: 'Help',
        categoryId,
        body: 'first',
        priority,
      })
      expect(r.status).toBe(201)
      return (await j(r)) as { id: string; number: number; createdAt: number }
    }
    const row = (id: string) =>
      c.db.selectFrom('tickets').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    const num = (v: number | string | null) => (v === null ? null : Number(v))
    const reply = async (s: { session: string }, n: number, body: Record<string, unknown> = {}) => {
      const r = await req(s, 'POST', `/api/tickets/${n}/messages`, {
        kind: 'public',
        body: 'hi',
        ...body,
      })
      expect(r.status).toBe(201)
      return await j(r)
    }
    const patch = async (n: number, body: Record<string, unknown>) => {
      const r = await req(agent, 'PATCH', `/api/agent/tickets/${n}`, body)
      expect(r.status).toBe(200)
      return await j(r)
    }
    return { ...c, admin, user, agent, categoryId, req, create, row, num, reply, patch }
  }

  test('create sets dues from priority targets', async () => {
    const c = await setup()
    const t = await c.create('urgent')
    const r = await c.row(t.id)
    expect(c.num(r.firstResponseDueAt)).toBe(t.createdAt + 60 * MIN)
    expect(c.num(r.resolveDueAt)).toBe(t.createdAt + 480 * MIN)
    expect(c.num(r.statusChangedAt)).toBe(t.createdAt)
    expect(c.num(r.slaPausedAt)).toBeNull()
    expect(Number(r.slaPausedMinutes)).toBe(0)
  })

  test('create follows custom business hours in general.timezone', async () => {
    // Friday 2026-12-04 17:30 Shanghai; weekdays 09:00-18:00.
    const c = await setup(Date.parse('2026-12-04T17:30:00+08:00'))
    const day = { start: '09:00', end: '18:00' }
    const put = await c.req(c.admin, 'PUT', '/api/admin/settings/sla', {
      ...SLA_DEFAULTS,
      businessHours: { mode: 'custom', week: [day, day, day, day, day, null, null] },
    })
    expect(put.status).toBe(200)
    const general = await c.req(c.admin, 'PUT', '/api/admin/settings/general', {
      siteName: 'Desk',
      primaryColor: '#2563eb',
      defaultLocale: 'zh',
      timezone: 'Asia/Shanghai',
      openInSiteUrl: '',
    })
    expect(general.status).toBe(200)
    const t = await c.create('urgent')
    const r = await c.row(t.id)
    // 30 minutes on Friday, 30 on Monday morning.
    expect(c.num(r.firstResponseDueAt)).toBe(Date.parse('2026-12-07T09:30:00+08:00'))
  })

  test('create leaves dues null while SLA is off', async () => {
    const c = await setup()
    const put = await c.req(c.admin, 'PUT', '/api/admin/settings/sla', {
      ...SLA_DEFAULTS,
      enabled: false,
    })
    expect(put.status).toBe(200)
    const t = await c.create('urgent')
    const r = await c.row(t.id)
    expect(r.firstResponseDueAt).toBeNull()
    expect(r.resolveDueAt).toBeNull()
    expect(c.num(r.statusChangedAt)).toBe(t.createdAt)
    const got = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t.number}`))
    expect(got.ticket.sla).toEqual({
      firstResponseDueAt: null,
      resolveDueAt: null,
      pausedAt: null,
      state: 'none',
    })
  })

  test('first public agent reply records first response; internal note does not', async () => {
    const c = await setup()
    const t = await c.create()
    c.advance(MIN)
    await c.reply(c.agent, t.number, { kind: 'internal' })
    expect((await c.row(t.id)).firstResponseAt).toBeNull()
    c.advance(MIN)
    const out = await c.reply(c.agent, t.number)
    expect(out.ticket.firstResponseAt).toBe(t.createdAt + 2 * MIN)
    expect(out.ticket.sla.state).toBe('ok')
    const r = await c.row(t.id)
    expect(c.num(r.firstResponseAt)).toBe(t.createdAt + 2 * MIN)
    // open -> in_progress is a status change.
    expect(r.status).toBe('in_progress')
    expect(c.num(r.statusChangedAt)).toBe(t.createdAt + 2 * MIN)
    c.advance(MIN)
    await c.reply(c.agent, t.number)
    expect(c.num((await c.row(t.id)).firstResponseAt)).toBe(t.createdAt + 2 * MIN)
  })

  test('waiting_user pauses resolution and resumes with credited minutes', async () => {
    const c = await setup()
    const t = await c.create()
    const due0 = c.num((await c.row(t.id)).resolveDueAt) as number
    c.advance(10 * MIN)
    const waiting = await c.reply(c.agent, t.number, { setStatus: 'waiting_user' })
    const pausedAt = t.createdAt + 10 * MIN
    expect(waiting.ticket.sla).toMatchObject({ pausedAt, state: 'paused', resolveDueAt: due0 })
    let r = await c.row(t.id)
    expect(c.num(r.slaPausedAt)).toBe(pausedAt)
    expect(c.num(r.statusChangedAt)).toBe(pausedAt)

    c.advance(3 * HOUR)
    await c.reply(c.user, t.number)
    r = await c.row(t.id)
    expect(r.status).toBe('open')
    expect(r.slaPausedAt).toBeNull()
    expect(Number(r.slaPausedMinutes)).toBe(180)
    expect(c.num(r.resolveDueAt)).toBe(due0 + 180 * MIN)
    expect(c.num(r.statusChangedAt)).toBe(pausedAt + 3 * HOUR)
    // The first response deadline does not pause.
    expect(c.num(r.firstResponseDueAt)).toBe(t.createdAt + 480 * MIN)
    // The user side never sees SLA.
    const mine = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    expect(mine.ticket).not.toHaveProperty('sla')
  })

  test('leaving waiting_user by agent patch or close also credits the pause', async () => {
    const c = await setup()
    const a = await c.create()
    const due0 = c.num((await c.row(a.id)).resolveDueAt) as number
    await c.reply(c.agent, a.number, { setStatus: 'waiting_user' })
    c.advance(HOUR)
    const out = await c.patch(a.number, { status: 'resolved' })
    expect(out.sla).toMatchObject({ resolveDueAt: due0 + 60 * MIN, pausedAt: null, state: 'met' })
    const r = await c.row(a.id)
    expect(c.num(r.statusChangedAt)).toBe(c.deps.now())
    expect(c.num(r.resolvedAt)).toBe(c.deps.now())

    const b = await c.create()
    const dueB = c.num((await c.row(b.id)).resolveDueAt) as number
    await c.reply(c.agent, b.number, { setStatus: 'waiting_user' })
    c.advance(2 * HOUR)
    const closed = await c.req(c.user, 'POST', `/api/tickets/${b.number}/close`)
    expect(closed.status).toBe(200)
    expect((await j(closed)).sla).toBeUndefined()
    const rb = await c.row(b.id)
    expect(Number(rb.slaPausedMinutes)).toBe(120)
    expect(c.num(rb.resolveDueAt)).toBe(dueB + 120 * MIN)
    expect(c.num(rb.statusChangedAt)).toBe(c.deps.now())
  })

  test('priority change recomputes dues from created_at keeping paused credit', async () => {
    const c = await setup()
    const t = await c.create('normal')
    // Paused for 3 hours, then the agent answers (first response done).
    await c.reply(c.agent, t.number, { setStatus: 'waiting_user' })
    c.advance(3 * HOUR)
    await c.reply(c.user, t.number)
    const before = await c.row(t.id)
    expect(c.num(before.firstResponseAt)).toBe(t.createdAt)
    await c.db.updateTable('tickets').set({ slaWarnedAt: 123 }).where('id', '=', t.id).execute()
    c.advance(MIN)
    const out = await c.patch(t.number, { priority: 'urgent' })
    const r = await c.row(t.id)
    expect(c.num(r.resolveDueAt)).toBe(t.createdAt + (480 + 180) * MIN)
    // First response already given: its deadline stays.
    expect(c.num(r.firstResponseDueAt)).toBe(c.num(before.firstResponseDueAt))
    expect(r.slaWarnedAt).toBeNull()
    expect(out.sla.resolveDueAt).toBe(t.createdAt + (480 + 180) * MIN)
    // Priority alone is not a status change.
    expect(c.num(r.statusChangedAt)).toBe(c.num(before.statusChangedAt))

    // Without a first response, both deadlines move.
    const u = await c.create('low')
    await c.patch(u.number, { priority: 'high' })
    const ru = await c.row(u.id)
    expect(c.num(ru.firstResponseDueAt)).toBe(u.createdAt + 240 * MIN)
    expect(c.num(ru.resolveDueAt)).toBe(u.createdAt + 1440 * MIN)
  })

  test('tickets without dues stay without SLA through pauses and priority changes', async () => {
    const c = await setup()
    const t = await c.create()
    // Like a pre-P4 ticket.
    await c.db
      .updateTable('tickets')
      .set({ firstResponseDueAt: null, resolveDueAt: null })
      .where('id', '=', t.id)
      .execute()
    await c.reply(c.agent, t.number, { setStatus: 'waiting_user' })
    c.advance(HOUR)
    await c.reply(c.user, t.number)
    await c.patch(t.number, { priority: 'urgent' })
    const r = await c.row(t.id)
    expect(r.firstResponseDueAt).toBeNull()
    expect(r.resolveDueAt).toBeNull()
    expect(r.slaPausedAt).toBeNull()
    expect(Number(r.slaPausedMinutes)).toBe(0)
  })

  test('a priority change racing a resume reply makes the reply lose (409)', async () => {
    const c = await setup()
    const t = await c.create('normal')
    await c.reply(c.agent, t.number, { setStatus: 'waiting_user' })
    c.advance(HOUR)
    const user = await getUserById(c.db, c.user.userId)
    if (!user) throw new Error('user missing')
    await expect(
      replyToTicket(
        c.deps,
        { user, role: 'user' },
        t.number,
        ReplyBody.parse({ kind: 'public', body: 'back' }),
        {
          // An agent raises the priority after the reply read the ticket (still waiting_user).
          afterRead: async () => {
            c.advance(5)
            await c.patch(t.number, { priority: 'urgent' })
            c.advance(5)
          },
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'TICKET_CHANGED' })
    const r = await c.row(t.id)
    expect(r).toMatchObject({ priority: 'urgent', status: 'waiting_user' })
    // The PATCH's urgent deadline stands; the reply's normal-priority one did not overwrite it.
    expect(c.num(r.resolveDueAt)).toBe(t.createdAt + 480 * MIN)
    expect(c.num(r.slaPausedAt)).toBe(t.createdAt)
    expect(Number(r.slaPausedMinutes)).toBe(0)
  })

  test('a deadline too far out to compute is stored as NULL and logged', async () => {
    const c = await setup()
    const put = await c.req(c.admin, 'PUT', '/api/admin/settings/sla', {
      ...SLA_DEFAULTS,
      targets: {
        ...SLA_DEFAULTS.targets,
        low: { firstResponseMinutes: 1440, resolveMinutes: 1_000_000 },
      },
      // One hour a week: 1,000,000 minutes is centuries away.
      businessHours: {
        mode: 'custom',
        week: [{ start: '09:00', end: '10:00' }, null, null, null, null, null, null],
      },
    })
    expect(put.status).toBe(200)
    const t = await c.create('low')
    const r = await c.row(t.id)
    expect(r.resolveDueAt).toBeNull()
    expect(r.firstResponseDueAt).not.toBeNull()
    const warned = c.logs.map((l) => JSON.parse(l)).filter((l) => l.level === 'warn')
    expect(warned).toEqual([
      {
        level: 'warn',
        msg: 'sla deadline out of range, stored without SLA',
        data: { timezone: 'UTC', targetMinutes: 1_000_000 },
      },
    ])
  })

  test('user reply to a resolved ticket clears resolved_at', async () => {
    const c = await setup()
    const t = await c.create()
    await c.reply(c.agent, t.number, { setStatus: 'resolved' })
    expect(c.num((await c.row(t.id)).resolvedAt)).toBe(t.createdAt)
    c.advance(MIN)
    const out = await c.reply(c.user, t.number)
    expect(out.ticket.status).toBe('open')
    expect(out.ticket.resolvedAt).toBeNull()
    const r = await c.row(t.id)
    expect(r.resolvedAt).toBeNull()
    expect(c.num(r.statusChangedAt)).toBe(t.createdAt + MIN)
  })

  test('ticket DTO: agent side has sla, user side omits it', async () => {
    const c = await setup()
    const t = await c.create('urgent')
    expect(t).not.toHaveProperty('sla')
    const sla = {
      firstResponseDueAt: t.createdAt + 60 * MIN,
      resolveDueAt: t.createdAt + 480 * MIN,
      pausedAt: null,
      state: 'at_risk',
    }
    const agentView = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t.number}`))
    expect(agentView.ticket.sla).toEqual(sla)
    const queue = await j(await c.req(c.agent, 'GET', '/api/agent/tickets'))
    expect(queue.items[0].sla).toEqual(sla)

    const userView = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    expect(userView.ticket).not.toHaveProperty('sla')
    const list = await j(await c.req(c.user, 'GET', '/api/tickets'))
    expect(list.items[0]).not.toHaveProperty('sla')
    const userReply = await c.reply(c.user, t.number)
    expect(userReply.ticket).not.toHaveProperty('sla')

    c.advance(61 * MIN)
    const late = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t.number}`))
    expect(late.ticket.sla.state).toBe('breached')
  })

  test('a ticket closed before its first-response due without a reply is not breached', async () => {
    const c = await setup()
    const early = await c.create('urgent')
    expect((await c.req(c.user, 'POST', `/api/tickets/${early.number}/close`)).status).toBe(200)
    const late = await c.create('urgent')
    c.advance(61 * MIN)
    expect((await c.req(c.user, 'POST', `/api/tickets/${late.number}/close`)).status).toBe(200)
    c.advance(HOUR)

    const state = async (n: number) =>
      (await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${n}`))).ticket.sla.state
    // Same rule as the statistics (ruling T8-3): neither met nor missed shows as met.
    expect(await state(early.number)).toBe('met')
    expect(await state(late.number)).toBe('breached')
  })
})

describe.each(dialectsUnderTest())('SLA and automation settings (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const agent = await loginAs(c, { id: 3, email: 'a@x.com', role: 'agent' })
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    return { ...c, admin, agent, req }
  }

  test('defaults, save, validation and audit', async () => {
    const c = await setup()
    expect(await j(await c.req(c.admin, 'GET', '/api/admin/settings/sla'))).toEqual(SLA_DEFAULTS)
    expect(await j(await c.req(c.admin, 'GET', '/api/admin/settings/automation'))).toEqual({
      autoResolveDays: 7,
      autoCloseDays: 7,
      autoAssign: 'none',
    })

    const day = { start: '09:00', end: '24:00' }
    const sla = {
      ...SLA_DEFAULTS,
      businessHours: { mode: 'custom', week: [day, null, null, null, null, null, null] },
    }
    const put = await c.req(c.admin, 'PUT', '/api/admin/settings/sla', sla)
    expect(put.status).toBe(200)
    expect(await j(put)).toEqual(sla)
    expect(await j(await c.req(c.admin, 'GET', '/api/admin/settings/sla'))).toEqual(sla)

    const auto = { autoResolveDays: 0, autoCloseDays: 90, autoAssign: 'round_robin' }
    const putAuto = await c.req(c.admin, 'PUT', '/api/admin/settings/automation', auto)
    expect(putAuto.status).toBe(200)
    expect(await j(await c.req(c.admin, 'GET', '/api/admin/settings/automation'))).toEqual(auto)

    const audits = await c.db
      .selectFrom('auditLogs')
      .select(['targetId', 'dataJson'])
      .where('action', '=', 'settings.update')
      .orderBy('createdAt')
      .execute()
    expect(audits.map((a) => [a.targetId, JSON.parse(a.dataJson as string)])).toEqual([
      ['sla', { key: 'sla' }],
      ['automation', { key: 'automation' }],
    ])

    for (const bad of [
      { ...sla, businessHours: { mode: 'custom', week: Array(7).fill(null) } },
      { ...sla, businessHours: { mode: 'custom', week: [{ start: '18:00', end: '09:00' }] } },
      { ...SLA_DEFAULTS, extra: 1 },
      {
        ...SLA_DEFAULTS,
        targets: { ...SLA_DEFAULTS.targets, low: { firstResponseMinutes: 0, resolveMinutes: 1 } },
      },
    ]) {
      expect((await c.req(c.admin, 'PUT', '/api/admin/settings/sla', bad)).status).toBe(400)
    }
    for (const bad of [
      { ...auto, autoResolveDays: 91 },
      { ...auto, autoAssign: 'random' },
    ]) {
      expect((await c.req(c.admin, 'PUT', '/api/admin/settings/automation', bad)).status).toBe(400)
    }
    for (const path of ['/api/admin/settings/sla', '/api/admin/settings/automation']) {
      expect((await c.req(c.agent, 'GET', path)).status).toBe(403)
    }
  })
})
