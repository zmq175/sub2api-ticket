import { afterAll, describe, expect, test } from 'vitest'
import { SESSION_TTL_MS } from '../src/auth/session'
import { revokeLinks } from '../src/domain/links'
import { deriveKey } from '../src/security/derive-key'
import {
  LINK_TTL_MS,
  signTicketLink,
  signUnsubscribe,
  UNSUBSCRIBE_PREFS,
  verifyTicketLink,
  verifyUnsubscribe,
} from '../src/security/ticket-link'
import { makePng } from './attachment-fixtures'
import {
  closeAll,
  createTestContext,
  dialectsUnderTest,
  exchangeLink,
  linkSession,
  loginAs,
  seedCategory,
} from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const SECRET = 'test-secret-test-secret-test-secret-0123'
const OTHER = 'other-secret-other-secret-other-secret-99'
const T_A = '0190a000-0000-7000-8000-00000000000a'
const T_B = '0190a000-0000-7000-8000-00000000000b'
const U_1 = '0190b000-0000-7000-8000-000000000001'
const U_2 = '0190b000-0000-7000-8000-000000000002'
const NOW = 1_700_000_000_000

function b64u(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
const enc = (s: string) => b64u(new TextEncoder().encode(s))
const dec = (s: string) =>
  new TextDecoder().decode(
    Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0)),
  )

/** HMAC-SHA256 over `data` with the HKDF key for `info`, optionally truncated. */
async function macWith(info: string, data: string, bytes = 32): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    (await deriveKey(SECRET, info)) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)))
  return b64u(sig.slice(0, bytes))
}

describe('ticket link codes', () => {
  const exp = NOW + LINK_TTL_MS

  test('LINK_TTL_MS is 14 days', () => {
    expect(LINK_TTL_MS).toBe(14 * 24 * 60 * 60 * 1000)
  })

  test('link code round trip', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp, generation: 0 })
    expect(k).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(k.length).toBeGreaterThanOrEqual(10)
    expect(k.length).toBeLessThanOrEqual(300) // LinkExchangeBody.k
    expect(await verifyTicketLink(SECRET, k, NOW, 0)).toEqual({ ticketId: T_A, userId: U_1, exp })
    expect(await verifyTicketLink(SECRET, k, exp, 0)).toEqual({ ticketId: T_A, userId: U_1, exp })
    // documented layout: base64url("{exp36}.{ticketId}.{userId}.{mac16 base64url}")
    const parts = dec(k).split('.')
    expect(parts).toHaveLength(4)
    expect(parts[0]).toBe(exp.toString(36))
    expect(parts[1]).toBe(T_A)
    expect(parts[2]).toBe(U_1)
    expect(parts[3]).toBe(await macWith('ticket-link:0', `${parts[0]}.${T_A}.${U_1}`, 16))
  })

  test('expired', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp, generation: 0 })
    expect(await verifyTicketLink(SECRET, k, exp + 1, 0)).toBe('expired')
    // a forged code is never reported as merely expired
    const p = dec(k).split('.')
    const forged = enc(`${(NOW - 1).toString(36)}.${p[1]}.${p[2]}.${p[3]}`)
    expect(await verifyTicketLink(SECRET, forged, NOW, 0)).toBeNull()
  })

  test('tampered', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp, generation: 0 })
    const p = dec(k).split('.')
    // extend the expiry
    expect(
      await verifyTicketLink(
        SECRET,
        enc(`${(exp * 2).toString(36)}.${p[1]}.${p[2]}.${p[3]}`),
        NOW,
        0,
      ),
    ).toBeNull()
    // flip a MAC character
    const mac = p[3] as string
    const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1)
    expect(
      await verifyTicketLink(SECRET, enc(`${p[0]}.${p[1]}.${p[2]}.${flipped}`), NOW, 0),
    ).toBeNull()
    // signed with another secret
    expect(await verifyTicketLink(OTHER, k, NOW, 0)).toBeNull()
  })

  test('ticket A code fails for B', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp, generation: 0 })
    const p = dec(k).split('.')
    expect(await verifyTicketLink(SECRET, enc(`${p[0]}.${T_B}.${p[2]}.${p[3]}`), NOW, 0)).toBeNull()
  })

  test('user segment swap fails', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp, generation: 0 })
    const p = dec(k).split('.')
    expect(await verifyTicketLink(SECRET, enc(`${p[0]}.${p[1]}.${U_2}.${p[3]}`), NOW, 0)).toBeNull()
    // swapping ticket and user segments fails too
    expect(
      await verifyTicketLink(SECRET, enc(`${p[0]}.${p[2]}.${p[1]}.${p[3]}`), NOW, 0),
    ).toBeNull()
  })

  test('malformed input is null, never a throw', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp, generation: 0 })
    const p = dec(k).split('.')
    const mac = p[3] as string
    const bad = [
      '',
      'x',
      '!!!!',
      `${k}=`,
      `${k}*`,
      'A'.repeat(513),
      enc('a'.repeat(400)),
      enc(`${p[0]}.${p[1]}.${p[2]}`), // 3 segments
      enc(`${p[0]}.${p[1]}.${p[2]}.${mac}.x`), // 5 segments
      enc(`.${p[1]}.${p[2]}.${mac}`), // empty exp
      enc(`ZZ.${p[1]}.${p[2]}.${mac}`), // not lower-case base36
      enc(`-1.${p[1]}.${p[2]}.${mac}`),
      enc(`1e9.${p[1]}.${p[2]}.${mac}`),
      enc(`${'z'.repeat(20)}.${p[1]}.${p[2]}.${mac}`), // beyond a safe integer
      enc(`${p[0]}..${p[2]}.${mac}`), // empty ticket id
      enc(`${p[0]}.${p[1]}.${p[2]}.${mac}=`), // padded MAC
      enc(`${p[0]}.${p[1]}.${p[2]}.${mac.slice(0, -1)}`), // short MAC
      enc(`${p[0]}.${p[1]}.${p[2]}.${mac}AA`), // long MAC
      enc(`${p[0]}.${p[1]}.${p[2]}.${'+'.repeat(22)}`), // non-base64url MAC
      enc(`${p[0]}.${p[1]} .${p[2]}.${mac}`), // id with a space
      b64u(new Uint8Array([0xff, 0xfe, 0x2e, 0x2e, 0x2e])), // not UTF-8
    ]
    for (const s of bad) {
      await expect(verifyTicketLink(SECRET, s, NOW, 0)).resolves.toBeNull()
    }
    // non-string at runtime (e.g. untyped JSON) is null too
    await expect(verifyTicketLink(SECRET, 42 as unknown as string, NOW, 0)).resolves.toBeNull()
  })

  test('a code verifies only for the generation it was signed for', async () => {
    const k1 = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp, generation: 1 })
    expect(await verifyTicketLink(SECRET, k1, NOW, 1)).toEqual({ ticketId: T_A, userId: U_1, exp })
    // the HKDF info is 'ticket-link:' + generation
    const p = dec(k1).split('.')
    expect(p[3]).toBe(await macWith('ticket-link:1', `${p[0]}.${T_A}.${U_1}`, 16))
    for (const g of [0, 2]) expect(await verifyTicketLink(SECRET, k1, NOW, g)).toBeNull()
    const k0 = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp, generation: 0 })
    expect(await verifyTicketLink(SECRET, k0, NOW, 1)).toBeNull()
    // an expired code of an earlier generation is invalid, not merely expired
    expect(await verifyTicketLink(SECRET, k0, exp + 1, 1)).toBeNull()
    await expect(
      signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp, generation: -1 }),
    ).rejects.toThrow()
  })

  test('signing rejects ids that would break the segment layout', async () => {
    await expect(
      signTicketLink(SECRET, { ticketId: 'a.b', userId: U_1, exp, generation: 0 }),
    ).rejects.toThrow()
    await expect(
      signTicketLink(SECRET, { ticketId: T_A, userId: '', exp, generation: 0 }),
    ).rejects.toThrow()
    await expect(
      signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp: -1, generation: 0 }),
    ).rejects.toThrow()
    await expect(
      signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp: 1.5, generation: 0 }),
    ).rejects.toThrow()
  })
})

describe('unsubscribe tokens', () => {
  test('round trip for every pref; tokens do not expire', async () => {
    expect([...UNSUBSCRIBE_PREFS].sort()).toEqual([
      'assigned',
      'newTicket',
      'replies',
      'slaWarning',
      'userReply',
    ])
    for (const pref of UNSUBSCRIBE_PREFS) {
      const t = await signUnsubscribe(SECRET, U_1, pref)
      expect(t).toMatch(/^[A-Za-z0-9_-]+$/)
      expect(await verifyUnsubscribe(SECRET, t)).toEqual({ userId: U_1, pref })
      // documented layout: base64url("{userId}.{pref}.{mac32 base64url}")
      expect(dec(t)).toBe(`${U_1}.${pref}.${await macWith('unsubscribe', `${U_1}.${pref}`)}`)
    }
  })

  test('tampered unsubscribe token rejected', async () => {
    const t = await signUnsubscribe(SECRET, U_1, 'replies')
    const p = dec(t).split('.')
    expect(await verifyUnsubscribe(SECRET, enc(`${U_2}.${p[1]}.${p[2]}`))).toBeNull()
    expect(await verifyUnsubscribe(SECRET, enc(`${p[0]}.newTicket.${p[2]}`))).toBeNull()
    expect(await verifyUnsubscribe(SECRET, enc(`${p[0]}.bogus.${p[2]}`))).toBeNull()
    expect(await verifyUnsubscribe(OTHER, t)).toBeNull()
    const mac = p[2] as string
    for (const s of [
      '',
      'A'.repeat(513),
      `${t}*`,
      enc(`${p[0]}.${p[1]}`),
      enc(`${p[0]}.${p[1]}.${mac}.x`),
      enc(`${p[0]}.${p[1]}.${mac.slice(0, 22)}`), // truncated (link-sized) MAC
      enc(`${p[0]}.${p[1]}.${mac}=`),
      enc(`${p[0]}.__proto__.${mac}`),
      enc(`${p[0]}.toString.${mac}`),
    ]) {
      await expect(verifyUnsubscribe(SECRET, s)).resolves.toBeNull()
    }
    await expect(verifyUnsubscribe(SECRET, null as unknown as string)).resolves.toBeNull()
  })

  test('signing rejects an unknown pref or an id with a dot', async () => {
    await expect(signUnsubscribe(SECRET, U_1, 'bogus' as 'replies')).rejects.toThrow()
    await expect(signUnsubscribe(SECRET, 'a.b', 'replies')).rejects.toThrow()
  })
})

describe('strict decoding', () => {
  test('a BOM-prefixed token is not the canonical token', async () => {
    const k = await signTicketLink(SECRET, {
      ticketId: T_A,
      userId: U_1,
      exp: NOW + LINK_TTL_MS,
      generation: 0,
    })
    const t = await signUnsubscribe(SECRET, U_1, 'replies')
    expect(await verifyTicketLink(SECRET, enc(`\uFEFF${dec(k)}`), NOW, 0)).toBeNull()
    expect(await verifyUnsubscribe(SECRET, enc(`\uFEFF${dec(t)}`))).toBeNull()
  })
})

describe('key separation', () => {
  test('a link code is not an unsubscribe token, and the reverse', async () => {
    const k = await signTicketLink(SECRET, {
      ticketId: T_A,
      userId: U_1,
      exp: NOW + LINK_TTL_MS,
      generation: 0,
    })
    const t = await signUnsubscribe(SECRET, U_1, 'replies')
    expect(await verifyUnsubscribe(SECRET, k)).toBeNull()
    expect(await verifyTicketLink(SECRET, t, NOW, 0)).toBeNull()
  })

  test('a well-formed token MACed with the other purpose key is rejected', async () => {
    // Same layout, wrong HKDF info: only the derived key differs.
    const crossUnsub = enc(`${U_1}.replies.${await macWith('ticket-link:0', `${U_1}.replies`)}`)
    expect(await verifyUnsubscribe(SECRET, crossUnsub)).toBeNull()
    const okUnsub = enc(`${U_1}.replies.${await macWith('unsubscribe', `${U_1}.replies`)}`)
    expect(await verifyUnsubscribe(SECRET, okUnsub)).toEqual({ userId: U_1, pref: 'replies' })

    const head = `${(NOW + 1000).toString(36)}.${T_A}.${U_1}`
    const crossLink = enc(`${head}.${await macWith('unsubscribe', head, 16)}`)
    expect(await verifyTicketLink(SECRET, crossLink, NOW, 0)).toBeNull()
    const okLink = enc(`${head}.${await macWith('ticket-link:0', head, 16)}`)
    expect(await verifyTicketLink(SECRET, okLink, NOW, 0)).toEqual({
      ticketId: T_A,
      userId: U_1,
      exp: NOW + 1000,
    })
  })
})

describe.each(dialectsUnderTest())('deep links and scoped sessions (%s)', (d) => {
  async function setup(opts: Parameters<typeof createTestContext>[0] = { dialect: d }) {
    const c = await createTestContext(opts)
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const other = await loginAs(c, { id: 11, email: 'o@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
    const categoryId = await seedCategory(c)
    const call = (s: { session: string } | null, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: {
          ...(s ? { authorization: `Bearer ${s.session}` } : {}),
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const newTicket = async (s: { session: string }, subject: string) => {
      const r = await call(s, 'POST', '/api/tickets', { subject, categoryId, body: 'help' })
      expect(r.status).toBe(201)
      const t = await j(r)
      return { ticketId: t.id as string, number: t.number as number }
    }
    const a = await newTicket(user, 'A')
    const b = await newTicket(user, 'B')
    const sign = (
      ticketId: string,
      userId: string,
      exp = c.deps.now() + LINK_TTL_MS,
      generation = 0,
    ) => signTicketLink(c.deps.env.APP_SECRET, { ticketId, userId, exp, generation })
    const setLinks = async (linksEnabled: boolean) => {
      const r = await call(admin, 'PUT', '/api/admin/email/notifications', {
        linksEnabled,
        coalesceSeconds: 120,
        siteName: 'Help Desk',
        openInSiteUrl: 'https://sub2api.test/',
        defaultLocale: 'en',
      })
      expect(r.status).toBe(200)
    }
    const code = async (r: Response) => (await j(r)).error?.code as string | undefined
    return { ...c, user, other, agent, admin, call, newTicket, a, b, sign, setLinks, code }
  }

  test('exchange returns the session shape plus scope; /me reports it', async () => {
    const c = await setup()
    const r = await exchangeLink(c, c.a.number, await c.sign(c.a.ticketId, c.user.userId))
    expect(r.status).toBe(200)
    const body = await j(r)
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'scope', 'session', 'user'])
    expect(body.user).toEqual({ id: c.user.userId, email: 'u@x.com', username: 'u', role: 'user' })
    expect(body.scope).toEqual({ ticketNumber: c.a.number })
    expect(body.expiresAt).toBe(c.deps.now() + SESSION_TTL_MS)
    const me = await j(await c.call(body, 'GET', '/api/me'))
    expect(me).toEqual({ user: body.user, scope: { ticketNumber: c.a.number } })
    // an ordinary session reports no scope
    expect((await j(await c.call(c.user, 'GET', '/api/me'))).scope).toBeNull()
  })

  test('scoped session only reaches its ticket', async () => {
    const c = await setup()
    const s = await linkSession(c, { ...c.a, userId: c.user.userId })
    const denied: [string, string, unknown?][] = [
      ['GET', `/api/tickets/${c.b.number}`],
      ['GET', `/api/tickets/0${c.a.number}`],
      ['GET', '/api/tickets'],
      ['POST', '/api/tickets', { subject: 'x', categoryId: 'y', body: 'z' }],
      ['POST', `/api/tickets/${c.b.number}/messages`, { body: 'hi' }],
      ['POST', `/api/tickets/${c.a.number}/close`],
      ['GET', '/api/agent/tickets'],
      ['GET', `/api/agent/tickets/${c.b.number}`],
      ['PATCH', `/api/agent/tickets/${c.a.number}`, { priority: 'high' }],
      ['GET', '/api/agent/assignees'],
      ['GET', '/api/admin/team'],
      ['GET', '/api/admin/categories'],
      ['GET', '/api/admin/email/settings'],
      ['GET', '/api/admin/settings/attachments'],
      ['GET', '/api/me/notifications'],
      ['PUT', '/api/me/notifications', { replies: false }],
      // replies: public only, and no status change
      ['POST', `/api/tickets/${c.a.number}/messages`, { body: 'note', kind: 'internal' }],
      ['POST', `/api/tickets/${c.a.number}/messages`, { body: 'x', setStatus: 'resolved' }],
    ]
    for (const [method, path, body] of denied) {
      const r = await c.call(s, method, path, body)
      expect([method, path, r.status, await c.code(r)]).toEqual([
        method,
        path,
        403,
        'SCOPE_RESTRICTED',
      ])
    }

    // allowed
    expect((await c.call(s, 'GET', `/api/tickets/${c.a.number}`)).status).toBe(200)
    expect((await c.call(s, 'GET', '/api/categories')).status).toBe(200)
    expect((await c.call(s, 'GET', '/api/attachments/config')).status).toBe(200)
    const up = (headers: Record<string, string> = {}) =>
      c.app.request('/api/attachments', {
        method: 'POST',
        headers: { authorization: `Bearer ${s.session}`, 'x-filename': 'a.png', ...headers },
        body: makePng() as BodyInit,
      })
    const att = await up()
    expect(att.status).toBe(201)
    const attId = (await j(att)).id as string
    const gone = await j(await up())
    expect((await c.call(s, 'DELETE', `/api/attachments/${gone.id}`)).status).toBe(204)
    const reply = await c.call(s, 'POST', `/api/tickets/${c.a.number}/messages`, {
      body: 'thanks',
      attachmentIds: [attId],
    })
    expect(reply.status).toBe(201)
    const detail = await j(await c.call(s, 'GET', `/api/tickets/${c.a.number}`))
    expect(detail.messages.at(-1)).toMatchObject({ body: 'thanks', kind: 'public' })
    expect(detail.messages.at(-1).attachments).toHaveLength(1)
    // an attachment uploaded by someone else cannot be referenced (existing ownership rule)
    const foreign = await c.app.request('/api/attachments', {
      method: 'POST',
      headers: { authorization: `Bearer ${c.other.session}`, 'x-filename': 'a.png' },
      body: makePng() as BodyInit,
    })
    const foreignId = (await j(foreign)).id as string
    const bad = await c.call(s, 'POST', `/api/tickets/${c.a.number}/messages`, {
      body: 'x',
      attachmentIds: [foreignId],
    })
    expect([bad.status, await c.code(bad)]).toEqual([422, 'ATTACHMENT_INVALID'])
  })

  test('staff links: agent view of that ticket only, no staff actions', async () => {
    const c = await setup()
    // an internal note the agent view shows
    expect(
      (
        await c.call(c.admin, 'POST', `/api/tickets/${c.a.number}/messages`, {
          body: 'secret note',
          kind: 'internal',
        })
      ).status,
    ).toBe(201)
    const s = await linkSession(c, { ...c.a, userId: c.agent.userId })
    expect((await j(await c.call(s, 'GET', '/api/me'))).user.role).toBe('agent')
    const view = await c.call(s, 'GET', `/api/agent/tickets/${c.a.number}`)
    expect(view.status).toBe(200)
    expect((await j(view)).messages.some((m: { kind: string }) => m.kind === 'internal')).toBe(true)
    for (const [method, path, body] of [
      ['GET', '/api/agent/tickets'],
      ['GET', `/api/agent/tickets/${c.b.number}`],
      ['PATCH', `/api/agent/tickets/${c.a.number}`, { status: 'in_progress' }],
      ['GET', '/api/agent/assignees'],
      ['POST', `/api/tickets/${c.a.number}/messages`, { body: 'n', kind: 'internal' }],
      ['POST', `/api/tickets/${c.a.number}/messages`, { body: 'n', setStatus: 'waiting_user' }],
    ] as [string, string, unknown?][]) {
      const r = await c.call(s, method, path, body)
      expect([path, r.status, await c.code(r)]).toEqual([path, 403, 'SCOPE_RESTRICTED'])
    }
    const reply = await c.call(s, 'POST', `/api/tickets/${c.a.number}/messages`, { body: 'hi' })
    expect(reply.status).toBe(201)
    expect((await j(reply)).message).toMatchObject({ kind: 'public' })
  })

  test('links die with the user, the role or the switch', async () => {
    const c = await setup()
    // the user: disabled -> exchange is LINK_INVALID, issued session is USER_DISABLED
    const kUser = await c.sign(c.a.ticketId, c.user.userId)
    const sUser = await linkSession(c, { ...c.a, userId: c.user.userId })
    await c.db
      .updateTable('users')
      .set({ status: 'disabled' })
      .where('id', '=', c.user.userId)
      .execute()
    const ex = await exchangeLink(c, c.a.number, kUser)
    expect([ex.status, await c.code(ex)]).toEqual([403, 'LINK_INVALID'])
    const me = await c.call(sUser, 'GET', '/api/me')
    expect([me.status, await c.code(me)]).toEqual([403, 'USER_DISABLED'])
    await c.db
      .updateTable('users')
      .set({ status: 'active' })
      .where('id', '=', c.user.userId)
      .execute()

    // the role: an agent removed from the team can no longer exchange a staff link (not requester)
    const kAgent = await c.sign(c.a.ticketId, c.agent.userId)
    const sAgent = await linkSession(c, { ...c.a, userId: c.agent.userId })
    await c.db.deleteFrom('teamMembers').where('userId', '=', c.agent.userId).execute()
    const exA = await exchangeLink(c, c.a.number, kAgent)
    expect([exA.status, await c.code(exA)]).toEqual([403, 'LINK_INVALID'])
    // the issued session falls back to the user view and stays scoped
    const meA = await j(await c.call(sAgent, 'GET', '/api/me'))
    expect(meA.user.role).toBe('user')
    expect(meA.scope).toEqual({ ticketNumber: c.a.number })
    expect((await c.call(sAgent, 'GET', `/api/agent/tickets/${c.a.number}`)).status).toBe(403)
    expect((await c.call(sAgent, 'GET', `/api/tickets/${c.a.number}`)).status).toBe(404)

    // the switch: both the exchange and issued sessions get LINKS_DISABLED
    await c.setLinks(false)
    const exOff = await exchangeLink(c, c.a.number, kUser)
    expect([exOff.status, await c.code(exOff)]).toEqual([403, 'LINKS_DISABLED'])
    for (const path of ['/api/me', `/api/tickets/${c.a.number}`, '/api/tickets']) {
      const r = await c.call(sUser, 'GET', path)
      expect([path, r.status, await c.code(r)]).toEqual([path, 403, 'LINKS_DISABLED'])
    }
    // ordinary sessions are unaffected
    expect((await c.call(c.user, 'GET', `/api/tickets/${c.a.number}`)).status).toBe(200)
    await c.setLinks(true)
    expect((await c.call(sUser, 'GET', `/api/tickets/${c.a.number}`)).status).toBe(200)
    expect((await exchangeLink(c, c.a.number, kUser)).status).toBe(200)
  })

  test('code for ticket A cannot open ticket B via /auth/link', async () => {
    const c = await setup()
    const kA = await c.sign(c.a.ticketId, c.user.userId)
    for (const n of [c.b.number, 999]) {
      const r = await exchangeLink(c, n, kA)
      expect([n, r.status, await c.code(r)]).toEqual([n, 403, 'LINK_INVALID'])
    }
  })

  test('invalid, expired, foreign-recipient and unknown-user codes', async () => {
    const c = await setup()
    const bad = async (number: number, k: string, code = 'LINK_INVALID') => {
      const r = await exchangeLink(c, number, k)
      expect([r.status, await c.code(r)]).toEqual([403, code])
    }
    await bad(c.a.number, 'x'.repeat(40))
    await bad(
      c.a.number,
      await c.sign(c.a.ticketId, c.user.userId, c.deps.now() - 1),
      'LINK_EXPIRED',
    )
    // a valid code for a plain user who is not the requester
    await bad(c.a.number, await c.sign(c.a.ticketId, c.other.userId))
    // a valid code for a user id that does not exist
    await bad(c.a.number, await c.sign(c.a.ticketId, '0190b000-0000-7000-8000-00000000dead'))
    // a code signed with another secret
    await bad(
      c.a.number,
      await signTicketLink(OTHER, {
        ticketId: c.a.ticketId,
        userId: c.user.userId,
        exp: c.deps.now() + 1000,
        generation: 0,
      }),
    )
    // malformed body
    const r = await c.app.request('/api/auth/link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ number: c.a.number, k: 'short' }),
    })
    expect(r.status).toBe(400)
  })

  test('scoped session ends with the link code, at most a normal session TTL', async () => {
    const c = await setup()
    const exp = c.deps.now() + 3600_000
    const s = await linkSession(c, { ...c.a, userId: c.user.userId, exp })
    expect(s.expiresAt).toBe(exp)
    c.advance(3600_000)
    expect((await c.call(s, 'GET', '/api/me')).status).toBe(200)
    c.advance(1)
    const r = await c.call(s, 'GET', '/api/me')
    expect([r.status, await c.code(r)]).toEqual([401, 'SESSION_INVALID'])
  })

  test('link exchange is rate limited per client IP', async () => {
    const c = await setup({ dialect: d, clientIpSource: 'x-forwarded-for' })
    const k = 'x'.repeat(40)
    for (let i = 0; i < 30; i++) {
      const r = await exchangeLink(c, c.a.number, k, { 'x-forwarded-for': '203.0.113.7' })
      expect(r.status).toBe(403)
    }
    const limited = await exchangeLink(c, c.a.number, k, { 'x-forwarded-for': '203.0.113.7' })
    expect([limited.status, await c.code(limited)]).toEqual([429, 'RATE_LIMITED'])
    // another client is unaffected
    const ok = await exchangeLink(c, c.a.number, await c.sign(c.a.ticketId, c.user.userId), {
      'x-forwarded-for': '203.0.113.8',
    })
    expect(ok.status).toBe(200)
    c.advance(60_000)
    expect(
      (await exchangeLink(c, c.a.number, k, { 'x-forwarded-for': '203.0.113.7' })).status,
    ).toBe(403)
  })

  test('outbox mails carry working links', async () => {
    // Built exactly like Task 7's outbox renderer: {PUBLIC_URL}/t/{number}?k=signTicketLink(...).
    // The outbox-derived variant is added to the Task 10 e2e once both branches are merged.
    const c = await setup()
    const k0 = await c.sign(c.a.ticketId, c.user.userId)
    const href = `${c.deps.env.PUBLIC_URL}/t/${c.a.number}?k=${k0}`
    const url = new URL(href)
    const m = /^\/(?:agent\/)?t\/(\d+)$/.exec(url.pathname)
    expect(m).not.toBeNull()
    const k = url.searchParams.get('k') as string
    expect(k).toBe(k0)
    const r = await exchangeLink(c, Number(m?.[1]), k)
    expect(r.status).toBe(200)
    expect((await j(r)).scope).toEqual({ ticketNumber: c.a.number })
    // staff mails use /agent/t/{n}
    const kStaff = await c.sign(c.a.ticketId, c.agent.userId)
    const staffUrl = new URL(`${c.deps.env.PUBLIC_URL}/agent/t/${c.a.number}?k=${kStaff}`)
    const rs = await exchangeLink(c, c.a.number, staffUrl.searchParams.get('k') as string)
    expect(rs.status).toBe(200)
  })

  test('revoking links invalidates issued codes and scoped sessions immediately', async () => {
    const c = await setup()
    const k = await c.sign(c.a.ticketId, c.user.userId)
    const s = await linkSession(c, { ...c.a, userId: c.user.userId })
    const staff = await linkSession(c, { ...c.a, userId: c.agent.userId })
    expect((await c.call(s, 'GET', `/api/tickets/${c.a.number}`)).status).toBe(200)

    // admins only
    const denied = await c.call(c.agent, 'POST', '/api/admin/links/revoke')
    expect([denied.status, await c.code(denied)]).toEqual([403, 'FORBIDDEN'])
    const scopedAdmin = await linkSession(c, { ...c.a, userId: c.admin.userId })
    const viaLink = await c.call(scopedAdmin, 'POST', '/api/admin/links/revoke')
    expect([viaLink.status, await c.code(viaLink)]).toEqual([403, 'SCOPE_RESTRICTED'])

    const r = await c.call(c.admin, 'POST', '/api/admin/links/revoke')
    expect(r.status).toBe(200)
    // max(prev + 1, now): the clock, so it is above any generation ever issued
    const g1 = c.deps.now()
    expect(await j(r)).toEqual({ generation: g1 })

    // issued codes: LINK_INVALID (not expired)
    const ex = await exchangeLink(c, c.a.number, k)
    expect([ex.status, await c.code(ex)]).toEqual([403, 'LINK_INVALID'])
    // existing link sessions: the same answer as an expired session
    for (const session of [s, staff, scopedAdmin]) {
      for (const path of ['/api/me', `/api/tickets/${c.a.number}`]) {
        const dead = await c.call(session, 'GET', path)
        expect([path, dead.status, await c.code(dead)]).toEqual([path, 401, 'SESSION_INVALID'])
      }
    }
    const expiring = await linkSession(c, {
      ...c.a,
      userId: c.user.userId,
      exp: c.deps.now() + 1000,
      generation: g1,
    })
    c.advance(1001)
    const expired = await c.call(expiring, 'GET', '/api/me')
    expect([expired.status, await c.code(expired)]).toEqual([401, 'SESSION_INVALID'])
    // ordinary sessions are unaffected
    expect((await c.call(c.user, 'GET', `/api/tickets/${c.a.number}`)).status).toBe(200)

    // codes of the new generation (new mails) work
    const fresh = await linkSession(c, { ...c.a, userId: c.user.userId, generation: g1 })
    expect((await c.call(fresh, 'GET', `/api/tickets/${c.a.number}`)).status).toBe(200)

    // each revocation raises the generation and is audited
    // the clock moved on since: the clock again (always above the previous one)
    const g2 = c.deps.now()
    expect(g2).toBeGreaterThan(g1)
    expect(await j(await c.call(c.admin, 'POST', '/api/admin/links/revoke'))).toEqual({
      generation: g2,
    })
    const gone = await c.call(fresh, 'GET', '/api/me')
    expect([gone.status, await c.code(gone)]).toEqual([401, 'SESSION_INVALID'])
    const audits = await c.db
      .selectFrom('auditLogs')
      .select(['actorId', 'targetType', 'targetId', 'dataJson'])
      .where('action', '=', 'links.revoke')
      .orderBy('createdAt')
      .execute()
    expect(audits.map((a) => ({ ...a, dataJson: JSON.parse(a.dataJson as string) }))).toEqual([
      {
        actorId: c.admin.userId,
        targetType: 'settings',
        targetId: 'links',
        dataJson: { generation: g1 },
      },
      {
        actorId: c.admin.userId,
        targetType: 'settings',
        targetId: 'links',
        dataJson: { generation: g2 },
      },
    ])
  })

  /** A ticket by `user` whose first message carries one image; returns its signed URL. */
  async function imageTicket(c: Awaited<ReturnType<typeof setup>>) {
    const up = await c.app.request('/api/attachments', {
      method: 'POST',
      headers: { authorization: `Bearer ${c.user.session}` },
      body: makePng(7) as BodyInit,
    })
    expect(up.status).toBe(201)
    const att = await j(up)
    const categoryId = (await c.db.selectFrom('categories').select('id').executeTakeFirstOrThrow())
      .id
    const r = await c.call(c.user, 'POST', '/api/tickets', {
      subject: 'img',
      categoryId,
      body: 'b',
      attachmentIds: [att.id],
    })
    expect(r.status).toBe(201)
    const t = await j(r)
    const urlNow = async (who = c.user) =>
      (await j(await c.call(who, 'GET', `/api/tickets/${t.number}`))).messages[0].attachments[0]
        .url as string | null
    return { ticketId: t.id as string, number: t.number as number, urlNow }
  }

  test('corrupt links row fails closed', async () => {
    const c = await setup()
    const img = await imageTicket(c)
    const k = await c.sign(c.a.ticketId, c.user.userId)
    const s = await linkSession(c, { ...c.a, userId: c.user.userId })
    const fileUrl = await img.urlNow()
    expect(fileUrl).toMatch(/&g=0$/)
    expect((await c.app.request(fileUrl as string)).status).toBe(200)
    const unreadable = () =>
      c.logs.filter((l) => l.includes('"level":"error"') && l.includes('links setting')).length

    for (const corrupt of ['{not json', '{"generation":-1}', '"x"', 'null']) {
      await c.db
        .insertInto('settings')
        .values({ key: 'links', valueJson: corrupt, updatedAt: c.deps.now() })
        .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson: corrupt }))
        .execute()
      // mail-link exchange: LINK_INVALID
      const ex = await exchangeLink(c, c.a.number, k)
      expect([corrupt, ex.status, await c.code(ex)]).toEqual([corrupt, 403, 'LINK_INVALID'])
      // existing link session: like an expired session
      const me = await c.call(s, 'GET', '/api/me')
      expect([corrupt, me.status, await c.code(me)]).toEqual([corrupt, 401, 'SESSION_INVALID'])
      // attachment URLs signed before: FILE_LINK_INVALID; new DTOs carry no URL
      const f = await c.app.request(fileUrl as string)
      expect([corrupt, f.status, await c.code(f)]).toEqual([corrupt, 403, 'FILE_LINK_INVALID'])
      expect(await img.urlNow()).toBeNull()
      // ordinary sessions keep working
      expect((await c.call(c.user, 'GET', `/api/tickets/${c.a.number}`)).status).toBe(200)
    }
    // the error is logged once an hour, however many requests see it
    expect(unreadable()).toBe(1)
    c.advance(3600_000)
    await c.call(s, 'GET', '/api/me')
    await c.call(s, 'GET', '/api/me')
    expect(unreadable()).toBe(2)

    // revoking repairs the row: the lost generation is unknown, so the clock plus an hour
    const r = await c.call(c.admin, 'POST', '/api/admin/links/revoke')
    const g = c.deps.now() + 3600_000
    expect([r.status, await j(r)]).toEqual([200, { generation: g }])
    const ok = await linkSession(c, { ...c.a, userId: c.user.userId, generation: g })
    expect((await c.call(ok, 'GET', '/api/me')).status).toBe(200)
    const fresh = await img.urlNow()
    expect(fresh).toMatch(new RegExp(`&g=${g}$`))
    expect((await c.app.request(fresh as string)).status).toBe(200)
  })

  test('two revocations in the same millisecond write two increments and two audits, or one and one', async () => {
    const c = await setup()
    const now = c.deps.now()
    let inner: { generation: number } | undefined
    const outer = await revokeLinks(c.deps, c.admin.userId, {
      afterRead: async () => {
        // a second admin's revocation lands between this one's read and its write (same ms)
        if (!inner) inner = await revokeLinks(c.deps, c.admin.userId)
      },
    })
    expect(c.deps.now()).toBe(now)
    expect(inner).toEqual({ generation: now })
    expect(outer).toEqual({ generation: now + 1 })
    const stored = await c.db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'links')
      .executeTakeFirstOrThrow()
    expect(JSON.parse(stored.valueJson)).toMatchObject({ generation: now + 1 })
    const audits = await c.db
      .selectFrom('auditLogs')
      .select('dataJson')
      .where('action', '=', 'links.revoke')
      .execute()
    // one audit per increment, each with the generation it wrote
    const data = audits.map((a) => JSON.parse(a.dataJson as string) as { generation: number })
    expect(data.sort((x, y) => x.generation - y.generation)).toEqual([
      { generation: now },
      { generation: now + 1 },
    ])
  })

  test('revocation invalidates attachment URLs signed before it', async () => {
    const c = await setup()
    const img = await imageTicket(c)
    const before = (await img.urlNow()) as string
    expect((await c.app.request(before)).status).toBe(200)
    // a URL is signed for its generation: changing g breaks the signature
    const forged = before.replace(/&g=0$/, `&g=${c.deps.now()}`)
    expect((await c.app.request(forged)).status).toBe(403)
    expect((await c.call(c.admin, 'POST', '/api/admin/links/revoke')).status).toBe(200)
    const dead = await c.app.request(before)
    expect([dead.status, await c.code(dead)]).toEqual([403, 'FILE_LINK_INVALID'])
    const head = await c.app.request(before, { method: 'HEAD' })
    expect(head.status).toBe(403)
    // the forged URL now names the current generation, but its MAC is still the old one
    expect((await c.app.request(forged)).status).toBe(403)
    const after = (await img.urlNow()) as string
    expect(after).not.toBe(before)
    expect((await c.app.request(after)).status).toBe(200)
  })

  test('auth responses carry Cache-Control: no-store', async () => {
    const c = await setup()
    const post = (path: string, body: string) =>
      c.app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
    const responses = [
      await exchangeLink(c, c.a.number, await c.sign(c.a.ticketId, c.user.userId)),
      await exchangeLink(c, c.a.number, 'x'.repeat(40)),
      await post('/api/auth/link', '{not json'),
      await post('/api/auth/exchange', JSON.stringify({ token: 'tok-10' })),
      await post('/api/auth/exchange', JSON.stringify({ token: 'no-such-token' })),
      await post('/api/auth/exchange', JSON.stringify({})),
    ]
    expect(responses.map((r) => r.status)).toEqual([200, 403, 400, 200, 401, 400])
    for (const r of responses) expect(r.headers.get('cache-control')).toBe('no-store')
    // other routes keep their own caching
    expect((await c.call(null, 'GET', '/api/public/site')).headers.get('cache-control')).toBe(
      'public, max-age=60',
    )
  })

  test('/auth/link with links disabled returns LINKS_DISABLED even for a malformed body', async () => {
    const c = await setup()
    await c.setLinks(false)
    for (const body of ['{not json', '{}', JSON.stringify({ number: 'x', k: 1 })]) {
      const r = await c.app.request('/api/auth/link', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
      expect([body, r.status, await c.code(r)]).toEqual([body, 403, 'LINKS_DISABLED'])
    }
  })

  test('GET /api/public/site is anonymous and exposes only branding and links', async () => {
    const c = await setup()
    const r = await c.call(null, 'GET', '/api/public/site')
    expect(r.status).toBe(200)
    const branding = {
      logoUrl: null,
      primaryColor: '#2563eb',
      defaultLocale: 'zh',
      turnstileSiteKey: null,
    }
    expect(await j(r)).toEqual({
      siteName: '工单中心',
      openInSiteUrl: 'https://sub2api.test',
      ...branding,
    })
    // Until the general settings are saved, the P3 notification settings provide name and link.
    await c.setLinks(false)
    expect(await j(await c.call(null, 'GET', '/api/public/site'))).toEqual({
      siteName: 'Help Desk',
      openInSiteUrl: 'https://sub2api.test/',
      ...branding,
      defaultLocale: 'en',
    })
  })
})
