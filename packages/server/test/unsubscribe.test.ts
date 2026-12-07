import { afterAll, describe, expect, test } from 'vitest'
import { prefsByUser } from '../src/domain/prefs'
import { signTicketLink, signUnsubscribe } from '../src/security/ticket-link'
import {
  closeAll,
  createTestContext,
  dialectsUnderTest,
  loginAs,
  type TestContext,
} from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const MISSING_USER = '0190b000-0000-7000-8000-0000000000ff'

describe.each(dialectsUnderTest())('unsubscribe (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    return { ...c, user, agent }
  }
  const secret = (c: TestContext) => c.deps.env.APP_SECRET
  const prefsOf = (c: TestContext, s: { session: string }) =>
    c.app.request('/api/me/notifications', { headers: { authorization: `Bearer ${s.session}` } })
  const apiUnsub = (c: TestContext, t: unknown, ip = '203.0.113.1') =>
    c.app.request('/api/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify({ t }),
    })
  // What a mail client sends for RFC 8058 one-click: a form POST, no Origin, no auth.
  const oneClick = (c: TestContext, t: string, ip = '203.0.113.1') =>
    c.app.request(`/unsubscribe?t=${encodeURIComponent(t)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': ip },
      body: 'List-Unsubscribe=One-Click',
    })

  test('POST /api/unsubscribe turns the pref off without auth and is idempotent', async () => {
    const c = await setup()
    const t = await signUnsubscribe(secret(c), c.user.userId, 'replies')
    for (let i = 0; i < 2; i++) {
      const r = await apiUnsub(c, t)
      expect(r.status).toBe(200)
      expect(await j(r)).toEqual({ ok: true, kind: 'replies' })
      expect(await j(await prefsOf(c, c.user))).toEqual({ replies: false })
    }
  })

  test('one-click POST unsubscribes and is idempotent', async () => {
    const c = await setup()
    const t = await signUnsubscribe(secret(c), c.agent.userId, 'newTicket')
    for (let i = 0; i < 2; i++) {
      const r = await oneClick(c, t)
      expect(r.status).toBe(200)
      expect(r.headers.get('content-type')).toContain('text/plain')
      expect(r.headers.get('x-content-type-options')).toBe('nosniff')
      expect((await r.text()).length).toBeGreaterThan(0)
    }
    expect(await j(await prefsOf(c, c.agent))).toEqual({
      newTicket: false,
      assigned: true,
      userReply: true,
      replies: true,
      slaWarning: true,
    })
    // any content type / body is accepted; the token is in the query string
    const t2 = await signUnsubscribe(secret(c), c.agent.userId, 'assigned')
    const r = await c.app.request(`/unsubscribe?t=${t2}`, { method: 'POST' })
    expect(r.status).toBe(200)
    expect(await j(await prefsOf(c, c.agent))).toMatchObject({ assigned: false, userReply: true })
  })

  test('tampered unsubscribe token rejected', async () => {
    const c = await setup()
    const t = await signUnsubscribe(secret(c), c.user.userId, 'replies')
    // Replace the second-to-last character with one that differs from it (deciding by the last
    // character left the token unchanged whenever the second-to-last already matched).
    const forged = `${t.slice(0, -2)}${t.at(-2) === 'A' ? 'B' : 'A'}${t.slice(-1)}`
    expect(forged).not.toBe(t)
    for (const bad of [forged, '', 'x'.repeat(600)]) {
      const r = await apiUnsub(c, bad)
      expect(r.status).toBe(403)
      expect((await j(r)).error.code).toBe('LINK_INVALID')
    }
    // a ticket link code is not an unsubscribe token
    const k = await signTicketLink(secret(c), {
      ticketId: MISSING_USER,
      userId: c.user.userId,
      exp: c.deps.now() + 60_000,
      generation: 0,
    })
    expect((await apiUnsub(c, k)).status).toBe(403)
    // one-click form route: 403 plain text
    for (const bad of [forged, k]) {
      const r = await oneClick(c, bad)
      expect(r.status).toBe(403)
      expect(r.headers.get('content-type')).toContain('text/plain')
    }
    const noToken = await c.app.request('/unsubscribe', { method: 'POST' })
    expect(noToken.status).toBe(403)
    // nothing changed
    expect(await j(await prefsOf(c, c.user))).toEqual({ replies: true })
  })

  test('/api/unsubscribe body must be { t: string }', async () => {
    const c = await setup()
    for (const body of ['{}', '[]', '{"t":1}', 'nope']) {
      const r = await c.app.request('/api/unsubscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
      expect(r.status).toBe(400)
      expect((await j(r)).error.code).toBe('VALIDATION_FAILED')
    }
  })

  test('sla_warning mails unsubscribe with the slaWarning switch', async () => {
    const c = await setup()
    const t = await signUnsubscribe(secret(c), c.agent.userId, 'slaWarning')
    const r = await apiUnsub(c, t)
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({ ok: true, kind: 'slaWarning' })
    expect(await j(await prefsOf(c, c.agent))).toMatchObject({ slaWarning: false, userReply: true })
  })

  test('a token for a pref of the other role is accepted and stored', async () => {
    const c = await setup()
    // staff member who is also a requester: `replies` governs their own tickets
    const t = await signUnsubscribe(secret(c), c.agent.userId, 'replies')
    const r = await apiUnsub(c, t)
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({ ok: true, kind: 'replies' })
    expect((await prefsByUser(c.db, [c.agent.userId])).get(c.agent.userId)).toEqual({
      newTicket: true,
      assigned: true,
      userReply: true,
      replies: false,
      slaWarning: true,
    })
    // and a staff key for a requester (e.g. demoted agent) never fails either
    const t2 = await signUnsubscribe(secret(c), c.user.userId, 'userReply')
    expect(await j(await apiUnsub(c, t2))).toEqual({ ok: true, kind: 'userReply' })
    expect(await j(await prefsOf(c, c.user))).toEqual({ replies: true })
    expect((await prefsByUser(c.db, [c.user.userId])).get(c.user.userId)?.userReply).toBe(false)
  })

  test('missing or inactive user: ok, no 500', async () => {
    const c = await setup()
    const ghost = await signUnsubscribe(secret(c), MISSING_USER, 'replies')
    const r1 = await apiUnsub(c, ghost)
    expect(r1.status).toBe(200)
    expect(await j(r1)).toEqual({ ok: true, kind: 'replies' })
    expect((await oneClick(c, ghost)).status).toBe(200)
    expect(
      await c.db
        .selectFrom('notificationPrefs')
        .where('userId', '=', MISSING_USER)
        .selectAll()
        .execute(),
    ).toEqual([])

    await c.db
      .updateTable('users')
      .set({ status: 'disabled' })
      .where('id', '=', c.user.userId)
      .execute()
    const t = await signUnsubscribe(secret(c), c.user.userId, 'replies')
    const r2 = await apiUnsub(c, t)
    expect(r2.status).toBe(200)
    expect(await j(r2)).toEqual({ ok: true, kind: 'replies' })
  })

  test('GET /unsubscribe does not change prefs', async () => {
    const c = await setup()
    const t = await signUnsubscribe(secret(c), c.user.userId, 'replies')
    // The app itself has no GET route there (the SPA shell answers it in each runtime).
    const r = await c.app.request(`/unsubscribe?t=${t}`)
    expect(r.status).toBe(404)
    const h = await c.app.request(`/unsubscribe?t=${t}`, { method: 'HEAD' })
    expect(h.status).not.toBe(200)
    expect(await j(await prefsOf(c, c.user))).toEqual({ replies: true })
  })

  test('both endpoints are rate limited per client IP (Node: socket address)', async () => {
    const c = await setup()
    const t = await signUnsubscribe(secret(c), c.user.userId, 'replies')
    // Rotating every client-controlled header must not open a new bucket.
    const spoof = (i: number) => ({
      'cf-connecting-ip': `1.0.0.${i}`,
      'x-real-ip': `2.0.0.${i}`,
      'x-forwarded-for': `3.0.0.${i}`,
    })
    const from = (socket: string) => ({ incoming: { socket: { remoteAddress: socket } } })
    const api = (socket: string, i: number, token = t) =>
      c.app.request(
        '/api/unsubscribe',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...spoof(i) },
          body: JSON.stringify({ t: token }),
        },
        from(socket),
      )
    const form = (socket: string, i: number) =>
      c.app.request(`/unsubscribe?t=${t}`, { method: 'POST', headers: spoof(i) }, from(socket))

    for (let i = 0; i < 15; i++) expect((await api('198.51.100.7', i)).status).toBe(200)
    for (let i = 15; i < 30; i++) expect((await form('198.51.100.7', i)).status).toBe(200)
    const limited = await api('198.51.100.7', 31)
    expect(limited.status).toBe(429)
    expect((await j(limited)).error.code).toBe('RATE_LIMITED')
    const limitedForm = await form('198.51.100.7', 32)
    expect(limitedForm.status).toBe(429)
    expect(limitedForm.headers.get('content-type')).toContain('text/plain')
    // invalid tokens count too (no free guessing)
    expect((await api('198.51.100.7', 33, 'garbage')).status).toBe(429)
    // another client is unaffected
    expect((await api('198.51.100.8', 0)).status).toBe(200)
    // the window resets
    c.advance(60_000)
    expect((await api('198.51.100.7', 0)).status).toBe(200)
  })

  test('TRUST_PROXY: keyed by the rightmost X-Forwarded-For hop', async () => {
    const c = await createTestContext({ dialect: d, clientIpSource: 'x-forwarded-for' })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const t = await signUnsubscribe(secret(c), user.userId, 'replies')
    const send = (xff: string, cf = '9.9.9.9') =>
      c.app.request(
        `/unsubscribe?t=${t}`,
        { method: 'POST', headers: { 'x-forwarded-for': xff, 'cf-connecting-ip': cf } },
        { incoming: { socket: { remoteAddress: '127.0.0.1' } } },
      )
    // client-chosen left hops and cf-connecting-ip vary; the proxy-appended hop is the key
    for (let i = 0; i < 30; i++)
      expect((await send(`6.6.6.${i}, 203.0.113.5`, `8.8.8.${i}`)).status).toBe(200)
    expect((await send('7.7.7.7, 203.0.113.5')).status).toBe(429)
    expect((await send('7.7.7.7, 203.0.113.6')).status).toBe(200)
  })
})
