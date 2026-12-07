import { afterAll, describe, expect, test } from 'vitest'
import { coalesceNotifications } from '../src/domain/outbox'
import { sealSecret } from '../src/security/secret-box'
import {
  closeAll,
  createTestContext,
  dialectsUnderTest,
  linkSession,
  loginAs,
  seedCategory,
} from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const MIN = 60_000

describe.each(dialectsUnderTest())('satisfaction rating (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const other = await loginAs(c, { id: 11, email: 'o@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const categoryId = await seedCategory(c)
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const create = async (s = user) => {
      const r = await req(s, 'POST', '/api/tickets', { subject: 'Help', categoryId, body: 'first' })
      expect(r.status).toBe(201)
      c.advance(MIN)
      return (await j(r)) as { id: string; number: number }
    }
    const setStatus = async (n: number, status: string) => {
      const r = await req(agent, 'PATCH', `/api/agent/tickets/${n}`, { status })
      expect(r.status).toBe(200)
      c.advance(MIN)
    }
    const rate = (s: { session: string }, n: number, body: unknown) =>
      req(s, 'POST', `/api/tickets/${n}/rating`, body)
    const code = async (r: Response) => [r.status, (await j(r)).error?.code]
    return { ...c, user, other, agent, categoryId, req, create, setStatus, rate, code }
  }

  test('requester rates resolved ticket once; both ticket views show it', async () => {
    const c = await setup()
    const t = await c.create()
    await c.setStatus(t.number, 'resolved')
    const at = c.deps.now()
    const r = await c.rate(c.user, t.number, { rating: 5, comment: 'Quick and friendly' })
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({ rating: { rating: 5, comment: 'Quick and friendly', at } })

    c.advance(MIN)
    expect(await c.code(await c.rate(c.user, t.number, { rating: 1 }))).toEqual([
      409,
      'ALREADY_RATED',
    ])

    const mine = await j(await c.req(c.user, 'GET', `/api/tickets/${t.number}`))
    expect(mine.ticket.rating).toEqual({ rating: 5, comment: 'Quick and friendly', at })
    const staff = await j(await c.req(c.agent, 'GET', `/api/agent/tickets/${t.number}`))
    expect(staff.ticket.rating).toEqual({ rating: 5, comment: 'Quick and friendly', at })
    // Unrated tickets carry `rating: null` in lists too.
    const fresh = await c.create()
    const list = await j(await c.req(c.user, 'GET', '/api/tickets'))
    expect(list.items.find((x: { number: number }) => x.number === fresh.number).rating).toBeNull()
    // The stored row matches; the comment is optional.
    const row = await c.db
      .selectFrom('tickets')
      .select(['rating', 'ratingComment', 'ratedAt'])
      .where('id', '=', t.id)
      .executeTakeFirstOrThrow()
    expect([row.rating, row.ratingComment, Number(row.ratedAt)]).toEqual([
      5,
      'Quick and friendly',
      at,
    ])
  })

  test('closed tickets can be rated; without a comment it is null', async () => {
    const c = await setup()
    const t = await c.create()
    await c.setStatus(t.number, 'closed')
    const r = await c.rate(c.user, t.number, { rating: 3 })
    expect(r.status).toBe(200)
    expect((await j(r)).rating).toEqual({ rating: 3, comment: null, at: c.deps.now() })
  })

  test('the comment is stored trimmed; whitespace only is null', async () => {
    const c = await setup()
    const a = await c.create()
    const b = await c.create()
    await c.setStatus(a.number, 'resolved')
    await c.setStatus(b.number, 'resolved')
    const ra = await c.rate(c.user, a.number, { rating: 4, comment: '  thanks!\n ' })
    expect((await j(ra)).rating.comment).toBe('thanks!')
    const rb = await c.rate(c.user, b.number, { rating: 4, comment: ' \n\t ' })
    expect((await j(rb)).rating.comment).toBeNull()
    const rows = await c.db
      .selectFrom('tickets')
      .select(['id', 'ratingComment'])
      .where('id', 'in', [a.id, b.id])
      .execute()
    expect(new Map(rows.map((x) => [x.id, x.ratingComment]))).toEqual(
      new Map([
        [a.id, 'thanks!'],
        [b.id, null],
      ]),
    )
  })

  test('open, in_progress and waiting_user tickets cannot be rated (409 INVALID_TRANSITION)', async () => {
    const c = await setup()
    const t = await c.create()
    expect(await c.code(await c.rate(c.user, t.number, { rating: 4 }))).toEqual([
      409,
      'INVALID_TRANSITION',
    ])
    for (const status of ['in_progress', 'waiting_user']) {
      await c.setStatus(t.number, status)
      expect(await c.code(await c.rate(c.user, t.number, { rating: 4 }))).toEqual([
        409,
        'INVALID_TRANSITION',
      ])
    }
    const row = await c.db
      .selectFrom('tickets')
      .select('rating')
      .where('id', '=', t.id)
      .executeTakeFirstOrThrow()
    expect(row.rating).toBeNull()
  })

  test('only the requester: agent 403, another user 404; body is validated', async () => {
    const c = await setup()
    const t = await c.create()
    await c.setStatus(t.number, 'resolved')
    expect(await c.code(await c.rate(c.agent, t.number, { rating: 5 }))).toEqual([403, 'FORBIDDEN'])
    expect(await c.code(await c.rate(c.other, t.number, { rating: 5 }))).toEqual([
      404,
      'TICKET_NOT_FOUND',
    ])
    for (const body of [
      { rating: 0 },
      { rating: 6 },
      { rating: 4.5 },
      { rating: '5' },
      {},
      { rating: 5, comment: 'x'.repeat(1001) },
    ]) {
      expect(await c.code(await c.rate(c.user, t.number, body))).toEqual([400, 'VALIDATION_FAILED'])
    }
    // A 1000-character comment is fine.
    const ok = await c.rate(c.user, t.number, { rating: 2, comment: 'y'.repeat(1000) })
    expect(ok.status).toBe(200)
  })

  test('a restricted (email link) session may rate only its own ticket', async () => {
    const c = await setup()
    const a = await c.create()
    const b = await c.create()
    await c.setStatus(a.number, 'resolved')
    await c.setStatus(b.number, 'resolved')
    const link = await linkSession(c, { ticketId: a.id, number: a.number, userId: c.user.userId })
    expect(await c.code(await c.rate(link, b.number, { rating: 5 }))).toEqual([
      403,
      'SCOPE_RESTRICTED',
    ])
    const r = await c.rate(link, a.number, { rating: 4, comment: 'via mail' })
    expect(r.status).toBe(200)
    expect((await j(r)).rating.rating).toBe(4)
  })

  test('resolved mail contains rating link ending in #rate (site URL when links are off)', async () => {
    const c = await setup()
    const putSetting = async (key: string, value: unknown) => {
      const now = c.deps.now()
      const valueJson = JSON.stringify(value)
      await c.db
        .insertInto('settings')
        .values({ key, valueJson, updatedAt: now })
        .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt: now }))
        .execute()
    }
    await putSetting('email', {
      enabled: true,
      provider: 'resend',
      fromName: 'Support',
      fromAddress: 'support@x.com',
      replyTo: '',
      smtp: null,
      resendApiKeySealed: await sealSecret(c.deps.env.APP_SECRET, 're_test_key_123456'),
    })
    const notif = {
      linksEnabled: true,
      coalesceSeconds: 0,
      siteName: 'Help Desk',
      openInSiteUrl: 'https://sub2api.test/tickets',
      defaultLocale: 'en',
    }
    await putSetting('email.notifications', notif)
    const resolvedMail = async (ticketId: string) => {
      await coalesceNotifications(c.deps)
      return await c.db
        .selectFrom('emailOutbox')
        .selectAll()
        .where('ticketId', '=', ticketId)
        .where('kind', '=', 'ticket_resolved')
        .executeTakeFirstOrThrow()
    }

    for (const locale of ['en', 'zh']) {
      await c.db.updateTable('users').set({ locale }).where('id', '=', c.user.userId).execute()
      const t = await c.create()
      await coalesceNotifications(c.deps)
      await c.setStatus(t.number, 'resolved')
      const mail = await resolvedMail(t.id)
      const link = new RegExp(`https://tickets\\.test/t/${t.number}\\?k=[A-Za-z0-9_.-]+#rate`)
      expect(mail.textBody).toMatch(link)
      expect(mail.htmlBody).toMatch(
        new RegExp(`href="https://tickets\\.test/t/${t.number}\\?k=[A-Za-z0-9_.-]+#rate"`),
      )
      expect(mail.textBody).toMatch(locale === 'en' ? /Rate/ : /评分/)
    }

    await putSetting('email.notifications', { ...notif, linksEnabled: false })
    const t = await c.create()
    await coalesceNotifications(c.deps)
    await c.setStatus(t.number, 'resolved')
    const mail = await resolvedMail(t.id)
    expect(mail.textBody).not.toContain('#rate')
    expect(mail.textBody).not.toContain('?k=')
    expect(mail.htmlBody).toContain('href="https://sub2api.test/tickets"')
  })
})
