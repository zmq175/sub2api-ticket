import type { AddressInfo, Server } from 'node:net'
import type { KyselyPlugin } from 'kysely'
import { SMTPServer } from 'smtp-server'
import { afterAll, describe, expect, test } from 'vitest'
import { NODE_MAIL_CAPABILITIES } from '../src/deps'
import { autoResolve, slaWarnings } from '../src/domain/automation'
import { revokeLinks } from '../src/domain/links'
import {
  coalesceNotifications,
  deliverOutbox,
  MAX_ATTEMPTS,
  resendFailedOutbox,
  SKIPPED_OUTBOX_ID,
} from '../src/domain/outbox'
import { uuidv7 } from '../src/ids'
import { MAIL_FOOTERS } from '../src/mail/templates'
import { sealSecret } from '../src/security/secret-box'
import { LINK_TTL_MS, verifyTicketLink, verifyUnsubscribe } from '../src/security/ticket-link'
import {
  closeAll,
  createTestContext,
  dialectsUnderTest,
  exchangeLink,
  loginAs,
  seedCategory,
} from './helpers'

const smtpServers: { close: () => Promise<void> }[] = []
afterAll(async () => {
  await Promise.all(smtpServers.map((s) => s.close()))
  await closeAll()
})

const SMTP_USER = 'mailer@x.com'
const SMTP_PASS = 'right-password'

/** A local SMTP server (plain, AUTH PLAIN/LOGIN) that rejects RCPT to `reject@x.com` with 550. */
async function startSmtp() {
  const rec = { auths: 0, mails: [] as string[] }
  const server = new SMTPServer({
    logger: false,
    disableReverseLookup: true,
    hideSTARTTLS: true,
    allowInsecureAuth: true,
    authMethods: ['PLAIN', 'LOGIN'],
    onAuth(auth, _s, cb) {
      rec.auths++
      if (auth.username === SMTP_USER && auth.password === SMTP_PASS) return cb(null, { user: 1 })
      cb(Object.assign(new Error('Invalid login'), { responseCode: 535 }))
    },
    onRcptTo(addr, _s, cb) {
      if (addr.address === 'reject@x.com') {
        return cb(Object.assign(new Error('No such user'), { responseCode: 550 }))
      }
      cb()
    },
    onData(stream, session, cb) {
      stream.on('data', () => {})
      stream.on('end', () => {
        rec.mails.push(...session.envelope.rcptTo.map((r) => r.address))
        cb()
      })
    },
  })
  server.on('error', () => {})
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = ((server as unknown as { server: Server }).server.address() as AddressInfo).port
  smtpServers.push({ close: () => new Promise<void>((r) => server.close(() => r())) })
  return { port, rec }
}

// biome-ignore lint/suspicious/noExplicitAny: test helper for loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const MIN = 60_000

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected a value')
  return v
}
const API_KEY = 're_live_SECRET_KEY_123456'
const RESEND = 'https://api.resend.com/emails'

interface ResendCall {
  from: string
  to: string[]
  subject: string
  html: string
  text: string
  headers: Record<string, string>
}

describe.each(dialectsUnderTest())('email outbox (%s)', (d) => {
  async function setup({ coalesceSeconds = 120 }: { coalesceSeconds?: number } = {}) {
    const c = await createTestContext({
      dialect: d,
      mailCapabilities: { ...NODE_MAIL_CAPABILITIES, cloudflare: true },
    })
    // Resend is faked at the fetch seam: every other URL still goes to the fake sub2api.
    const calls: ResendCall[] = []
    let respond: () => Response = () => Response.json({ id: `re-${calls.length}` })
    const passthrough = c.deps.fetch
    c.deps.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url !== RESEND) return passthrough(input, init)
      calls.push(JSON.parse(String(init?.body)))
      return respond()
    }
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const categoryId = await seedCategory(c)
    const putSetting = async (key: string, value: unknown) => {
      const now = c.deps.now()
      const valueJson = JSON.stringify(value)
      await c.db
        .insertInto('settings')
        .values({ key, valueJson, updatedAt: now })
        .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt: now }))
        .execute()
    }
    const sealed = await sealSecret(c.deps.env.APP_SECRET, API_KEY)
    const emailConfig = {
      enabled: true,
      provider: 'resend',
      fromName: 'Support',
      fromAddress: 'support@x.com',
      replyTo: '',
      smtp: null,
      resendApiKeySealed: sealed,
    }
    const setEmail = (patch: Record<string, unknown> = {}) =>
      putSetting('email', { ...emailConfig, ...patch })
    await setEmail()
    const notif = {
      linksEnabled: true,
      coalesceSeconds,
      siteName: 'Help Desk',
      openInSiteUrl: 'https://sub2api.test/tickets',
      defaultLocale: 'en',
    }
    const setNotif = (patch: Record<string, unknown> = {}) =>
      putSetting('email.notifications', { ...notif, ...patch })
    await setNotif()
    const req = (s: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    const create = async (subject = 'Help') => {
      const r = await req(user, 'POST', '/api/tickets', { subject, categoryId, body: 'first' })
      expect(r.status).toBe(201)
      return (await j(r)) as { id: string; number: number }
    }
    const reply = async (s: { session: string }, number: number, body: string, extra = {}) => {
      const r = await req(s, 'POST', `/api/tickets/${number}/messages`, { body, ...extra })
      expect(r.status).toBe(201)
    }
    const outbox = async () =>
      (
        await c.db
          .selectFrom('emailOutbox')
          .selectAll()
          .orderBy('createdAt')
          .orderBy('id')
          .execute()
      ).map((r) => ({
        ...r,
        attempts: Number(r.attempts),
        nextAttemptAt: r.nextAttemptAt === null ? null : Number(r.nextAttemptAt),
        headers: JSON.parse(r.headersJson) as Record<string, string>,
      }))
    const mailsTo = async (recipientId: string) =>
      (await outbox()).filter((r) => r.recipientId === recipientId)
    let clock = c.deps.now()
    const setTime = (t: number) => {
      c.advance(t - clock)
      clock = t
    }
    const advance = (ms: number) => setTime(clock + ms)
    return {
      ...c,
      user,
      agent,
      calls,
      setRespond: (f: () => Response) => {
        respond = f
      },
      setEmail,
      setNotif,
      req,
      create,
      reply,
      outbox,
      mailsTo,
      setTime,
      advance,
      now: () => clock,
    }
  }

  /** Inserts a ready-to-send outbox row directly. */
  async function pendingRow(c: Awaited<ReturnType<typeof setup>>, patch = {}) {
    const id = uuidv7()
    const now = c.deps.now()
    await c.db
      .insertInto('emailOutbox')
      .values({
        id,
        kind: 'agent_replied',
        ticketId: null,
        recipientId: c.user.userId,
        toEmail: 'u@x.com',
        locale: 'en',
        subject: 'Hello',
        textBody: 'text',
        htmlBody: '<p>html</p>',
        headersJson: JSON.stringify({ References: '<ticket-x@tickets.test>' }),
        status: 'pending',
        attempts: 0,
        nextAttemptAt: now,
        leaseUntil: null,
        lastError: null,
        providerMessageId: null,
        createdAt: now,
        sentAt: null,
        updatedAt: now,
        ...patch,
      })
      .execute()
    return id
  }

  const rowById = async (c: Awaited<ReturnType<typeof setup>>, id: string) =>
    must((await c.outbox()).find((r) => r.id === id))

  test('coalesces per recipient and ticket within the window', async () => {
    const c = await setup()
    const t = await c.create()
    const t0 = c.now()
    await c.reply(c.agent, t.number, 'one')
    c.setTime(t0 + 30_000)
    await c.reply(c.agent, t.number, 'two <img src=x onerror=1> a.b-c(d)')
    c.setTime(t0 + 90_000)
    await c.reply(c.agent, t.number, 'three')

    c.setTime(t0 + 119_000)
    await coalesceNotifications(c.deps)
    expect(await c.mailsTo(c.user.userId)).toHaveLength(0)

    c.setTime(t0 + 120_000)
    await coalesceNotifications(c.deps)
    const first = await c.mailsTo(c.user.userId)
    expect(first).toHaveLength(1)
    const m1 = must(first[0])
    // the recipient's own locale (set at sign-in) wins over defaultLocale
    expect(m1).toMatchObject({
      kind: 'digest',
      status: 'pending',
      toEmail: 'u@x.com',
      locale: 'zh',
    })
    expect(m1.nextAttemptAt).toBe(t0 + 120_000)
    for (const s of ['one', 'two', 'three']) expect(m1.textBody).toContain(s)
    expect(m1.htmlBody).not.toContain('<img')
    expect(m1.htmlBody).toContain('&lt;img')
    // text/plain shows user text literally (no Markdown escapes)
    expect(m1.textBody).toContain('two <img src=x onerror=1> a.b-c(d)')
    expect(m1.textBody).not.toContain('\\')

    c.setTime(t0 + 240_000)
    await c.reply(c.agent, t.number, 'four')
    c.setTime(t0 + 359_000)
    await coalesceNotifications(c.deps)
    expect(await c.mailsTo(c.user.userId)).toHaveLength(1)
    c.setTime(t0 + 360_000)
    await coalesceNotifications(c.deps)
    const both = await c.mailsTo(c.user.userId)
    expect(both).toHaveLength(2)
    const m2 = must(both[1])
    // a single event uses its own template
    expect(m2.kind).toBe('agent_replied')
    expect(m2.textBody).toContain('four')
    expect(m2.headers.References).toBe(`<ticket-${t.id}@tickets.test>`)
    expect(m2.headers.References).toBe(m1.headers.References)
    expect(m2.headers['In-Reply-To']).toBe(m1.headers['In-Reply-To'])

    // Message-ID is per outbox row; threading headers are per ticket
    await deliverOutbox(c.deps)
    const sent = c.calls.filter((x) => x.to[0] === 'u@x.com')
    expect(sent).toHaveLength(2)
    expect(sent.map((x) => x.headers['Message-ID']).sort()).toEqual(
      [`<${m1.id}@tickets.test>`, `<${m2.id}@tickets.test>`].sort(),
    )
    expect(new Set(sent.map((x) => x.headers.References)).size).toBe(1)
  })

  test('different recipients and tickets are separate mails', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const a = await c.create('A')
    const b = await c.create('B')
    await c.reply(c.agent, a.number, 'to A')
    await c.reply(c.agent, b.number, 'to B')
    expect(await coalesceNotifications(c.deps)).toEqual({ created: 4, skipped: 0 })
    const rows = await c.outbox()
    const pairs = rows.map((r) => `${r.recipientId}/${r.ticketId}`)
    expect(new Set(pairs).size).toBe(4)
    expect(pairs.sort()).toEqual(
      [
        `${c.agent.userId}/${a.id}`,
        `${c.agent.userId}/${b.id}`,
        `${c.user.userId}/${a.id}`,
        `${c.user.userId}/${b.id}`,
      ].sort(),
    )
  })

  test('coalesceSeconds=0 mails on next run', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    await c.reply(c.agent, t.number, 'quick')
    // no locale of their own: defaultLocale
    await c.db.updateTable('users').set({ locale: null }).where('id', '=', c.user.userId).execute()
    await coalesceNotifications(c.deps)
    const mails = await c.mailsTo(c.user.userId)
    expect(mails).toHaveLength(1)
    expect(mails[0]).toMatchObject({
      locale: 'en',
      subject: expect.stringContaining('[Help Desk]'),
    })
    // nothing left to claim
    expect(await coalesceNotifications(c.deps)).toEqual({ created: 0, skipped: 0 })
  })

  test('large groups are claimed in chunks and stay one mail', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    const now = c.deps.now()
    await c.db
      .insertInto('notificationEvents')
      .values(
        Array.from({ length: 60 }, (_, i) => ({
          id: uuidv7(),
          ticketId: t.id,
          recipientId: c.user.userId,
          kind: 'agent_replied',
          actorId: c.agent.userId,
          messageId: null,
          payloadJson: JSON.stringify({
            messageId: null,
            actorName: 'agent',
            excerpt: `update ${i}`,
            fromStatus: 'open',
            toStatus: 'in_progress',
          }),
          createdAt: now,
          outboxId: null,
        })),
      )
      .execute()
    await coalesceNotifications(c.deps)
    const mails = await c.mailsTo(c.user.userId)
    expect(mails).toHaveLength(1)
    const mail = must(mails[0])
    expect(mail.textBody).toContain('update 59')
    const claimed = await c.db
      .selectFrom('notificationEvents')
      .select('id')
      .where('outboxId', '=', mail.id)
      .execute()
    expect(claimed).toHaveLength(60)
  })

  async function addEvent(
    c: Awaited<ReturnType<typeof setup>>,
    ticketId: string,
    excerpt: string | null,
    kind = 'agent_replied',
  ) {
    const id = uuidv7()
    await c.db
      .insertInto('notificationEvents')
      .values({
        id,
        ticketId,
        recipientId: c.user.userId,
        kind,
        actorId: c.agent.userId,
        messageId: null,
        payloadJson: JSON.stringify({
          messageId: excerpt === null ? null : uuidv7(),
          actorName: 'agent',
          excerpt,
          fromStatus: 'open',
          toStatus: 'in_progress',
        }),
        createdAt: c.deps.now(),
        outboxId: null,
      })
      .execute()
    return id
  }

  test('attachment-only replies show the placeholder in digests too', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    await addEvent(c, t.id, 'with words')
    await addEvent(c, t.id, '')
    await c.setNotif({ defaultLocale: 'en' })
    await c.db.updateTable('users').set({ locale: 'en' }).where('id', '=', c.user.userId).execute()
    await coalesceNotifications(c.deps)
    const mail = must((await c.mailsTo(c.user.userId))[0])
    expect(mail.kind).toBe('digest')
    expect(mail.textBody).toContain('- agent · replied: with words')
    expect(mail.textBody).not.toMatch(/\*\*|\]\(/)
    expect(mail.textBody).toMatch(/: https:\/\/tickets\.test\/t\/\d+\?k=/)
    expect(mail.textBody).toContain('- agent · replied: (attachments only)')
  })

  test('a partial claim by another run is released and creates no mail', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    const a = await addEvent(c, t.id, 'one')
    const b = await addEvent(c, t.id, 'two')
    const res = await coalesceNotifications(
      c.deps,
      {},
      {
        afterRead: async (g) => {
          if (g.recipientId !== c.user.userId) return
          // someone else claims just one of this group's events
          await c.db
            .updateTable('notificationEvents')
            .set({ outboxId: 'other-run' })
            .where('id', '=', a)
            .execute()
        },
      },
    )
    expect(res.skipped).toBe(1)
    expect(await c.mailsTo(c.user.userId)).toHaveLength(0)
    const rows = await c.db
      .selectFrom('notificationEvents')
      .select(['id', 'outboxId'])
      .where('id', 'in', [a, b])
      .execute()
    expect(Object.fromEntries(rows.map((r) => [r.id, r.outboxId]))).toEqual({
      [a]: 'other-run',
      [b]: null,
    })
  })

  test('a group whose batch fails is logged and skipped; the other groups are still mailed', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    await c.reply(c.agent, t.number, 'hello') // user group (agent_replied); agent group (ticket_created)
    const seen: string[] = []
    const res = await coalesceNotifications(
      c.deps,
      {},
      {
        afterRead: async (g) => {
          seen.push(g.recipientId)
          // the first group's insert hits an existing primary key: its whole batch throws
          if (seen.length === 1) await pendingRow(c, { id: g.outboxId })
        },
      },
    )
    expect(seen).toHaveLength(2)
    expect(res.created).toBe(1)
    const failedRecipient = must(seen[0])
    const okRecipient = must(seen[1])
    expect((await c.mailsTo(okRecipient)).map((m) => m.status)).toEqual(['pending'])
    // the failed group's events were rolled back and wait for the next run
    const left = await c.db
      .selectFrom('notificationEvents')
      .select('outboxId')
      .where('recipientId', '=', failedRecipient)
      .execute()
    expect(left.map((e) => e.outboxId)).toEqual([null])
    expect(c.logs.some((l) => l.includes('notification group could not be stored'))).toBe(true)
  })

  test('a stored template that no longer renders falls back to the built-in one', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    await addEvent(c, t.id, 'hello')
    await c.db.updateTable('users').set({ locale: 'en' }).where('id', '=', c.user.userId).execute()
    // e.g. saved before a variable was removed: fails validation at render time
    await c.db
      .insertInto('emailTemplates')
      .values({
        kind: 'agent_replied',
        locale: 'en',
        subject: 'Broken {{nope}}',
        body: 'x',
        updatedAt: c.deps.now(),
      })
      .execute()
    await coalesceNotifications(c.deps)
    const mail = must((await c.mailsTo(c.user.userId))[0])
    expect(mail.subject).toContain('New reply on your ticket')
    expect(c.logs.some((l) => l.includes('retrying with the built-in template'))).toBe(true)
  })

  test('concurrent coalesce claims once', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    await c.reply(c.agent, t.number, 'one')
    await c.reply(c.agent, t.number, 'two')
    let inner: { created: number; skipped: number } | undefined
    const outer = await coalesceNotifications(
      c.deps,
      { limitGroups: 1 },
      {
        afterRead: async () => {
          if (inner) return
          inner = { created: 0, skipped: 0 }
          inner = await coalesceNotifications(c.deps)
        },
      },
    )
    expect(inner?.created).toBeGreaterThanOrEqual(1)
    expect(outer).toEqual({ created: 0, skipped: 1 })
    expect(await c.mailsTo(c.user.userId)).toHaveLength(1)
    // no event is claimed by an outbox row that does not exist
    const orphans = await c.db
      .selectFrom('notificationEvents as e')
      .leftJoin('emailOutbox as o', 'o.id', 'e.outboxId')
      .select('e.id')
      .where('e.outboxId', 'is not', null)
      .where('e.outboxId', '!=', SKIPPED_OUTBOX_ID)
      .where('o.id', 'is', null)
      .execute()
    expect(orphans).toEqual([])
    const unclaimed = await c.db
      .selectFrom('notificationEvents')
      .select('id')
      .where('outboxId', 'is', null)
      .execute()
    expect(unclaimed).toEqual([])
  })

  test('disabled or address-less recipients are claimed without a mail', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    await c.reply(c.agent, t.number, 'hello')
    await c.db
      .updateTable('users')
      .set({ status: 'disabled' })
      .where('id', '=', c.user.userId)
      .execute()
    const r = await coalesceNotifications(c.deps)
    expect(r.skipped).toBe(1)
    expect(await c.mailsTo(c.user.userId)).toHaveLength(0)
    const ev = await c.db
      .selectFrom('notificationEvents')
      .select('outboxId')
      .where('recipientId', '=', c.user.userId)
      .execute()
    expect(ev.map((e) => e.outboxId)).toEqual([SKIPPED_OUTBOX_ID])
  })

  test('mails carry a valid link code and unsubscribe header; resolved mails have none', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    await c.reply(c.agent, t.number, 'hi there')
    await coalesceNotifications(c.deps)
    const toUser = must((await c.mailsTo(c.user.userId))[0])
    const toAgent = must((await c.mailsTo(c.agent.userId))[0])

    const link = toUser.textBody.match(/https:\/\/tickets\.test\/t\/(\d+)\?k=([A-Za-z0-9_-]+)/)
    expect(link?.[1]).toBe(String(t.number))
    expect(await verifyTicketLink(c.deps.env.APP_SECRET, must(link?.[2]), c.deps.now(), 0)).toEqual(
      {
        ticketId: t.id,
        userId: c.user.userId,
        exp: expect.any(Number),
      },
    )
    // valid for 14 days, not longer
    expect(
      await verifyTicketLink(
        c.deps.env.APP_SECRET,
        must(link?.[2]),
        c.deps.now() + 14 * 24 * 3600_000 + 1,
        0,
      ),
    ).toBe('expired')
    const unsub = toUser.headers['List-Unsubscribe']?.match(
      /^<https:\/\/tickets\.test\/unsubscribe\?t=([A-Za-z0-9_-]+)>$/,
    )
    expect(await verifyUnsubscribe(c.deps.env.APP_SECRET, must(unsub?.[1]))).toEqual({
      userId: c.user.userId,
      pref: 'replies',
    })
    expect(toUser.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
    expect(toUser.headers['In-Reply-To']).toBe(`<ticket-${t.id}@tickets.test>`)

    // staff get the agent route and their own switch
    expect(toAgent.kind).toBe('ticket_created')
    expect(toAgent.textBody).toMatch(new RegExp(`https://tickets\\.test/agent/t/${t.number}\\?k=`))
    const agentUnsub = toAgent.headers['List-Unsubscribe']?.match(/t=([A-Za-z0-9_-]+)>$/)
    expect((await verifyUnsubscribe(c.deps.env.APP_SECRET, must(agentUnsub?.[1])))?.pref).toBe(
      'newTicket',
    )

    // links switched off: the site URL, no code
    await c.setNotif({ linksEnabled: false })
    await c.reply(c.agent, t.number, 'again')
    await coalesceNotifications(c.deps)
    const last = must((await c.mailsTo(c.user.userId)).at(-1))
    expect(last.textBody).toContain('https://sub2api.test/tickets')
    expect(last.textBody).not.toContain('?k=')
    await c.setNotif()

    // resolved: no unsubscribe header
    const r = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${t.number}`, {
      status: 'resolved',
    })
    expect(r.status).toBe(200)
    await coalesceNotifications(c.deps)
    const resolved = must(
      (await c.mailsTo(c.user.userId)).find((m) => m.kind === 'ticket_resolved'),
    )
    expect(resolved.htmlBody).toContain(MAIL_FOOTERS.status[resolved.locale as 'zh' | 'en'])
    expect(toUser.htmlBody).toContain(MAIL_FOOTERS.requester[toUser.locale as 'zh' | 'en'])
    expect(toAgent.htmlBody).toContain(MAIL_FOOTERS.staff[toAgent.locale as 'zh' | 'en'])
    expect(resolved.headers['List-Unsubscribe']).toBeUndefined()
    expect(resolved.headers['List-Unsubscribe-Post']).toBeUndefined()
    expect(resolved.headers.References).toBe(`<ticket-${t.id}@tickets.test>`)

    // delivered with the stored headers and the Message-ID
    await deliverOutbox(c.deps)
    const call = must(
      c.calls.find((x) => x.headers['Message-ID'] === `<${toUser.id}@tickets.test>`),
    )
    expect(call.headers).toMatchObject({
      'Message-ID': `<${toUser.id}@tickets.test>`,
      'In-Reply-To': `<ticket-${t.id}@tickets.test>`,
      References: `<ticket-${t.id}@tickets.test>`,
      'List-Unsubscribe': toUser.headers['List-Unsubscribe'],
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    })
    expect(call.from).toBe('Support <support@x.com>')
  })

  test('after links are revoked, new mails carry codes of the new generation that work', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    const t = await c.create()
    await c.reply(c.agent, t.number, 'before')
    await coalesceNotifications(c.deps)
    const codeOf = (body: string) => must(body.match(/\/t\/\d+\?k=([A-Za-z0-9_-]+)/)?.[1])
    const oldK = codeOf(must((await c.mailsTo(c.user.userId)).at(-1)).textBody)
    const admin = await loginAs(c, { id: 99, email: 'admin@x.com', role: 'admin' })
    // max(prev + 1, now): the clock
    const g = c.deps.now()
    expect(await revokeLinks(c.deps, admin.userId)).toEqual({ generation: g })
    await c.reply(c.agent, t.number, 'after')
    await coalesceNotifications(c.deps)
    const newK = codeOf(must((await c.mailsTo(c.user.userId)).at(-1)).textBody)
    const secret = c.deps.env.APP_SECRET
    expect(await verifyTicketLink(secret, newK, c.deps.now(), 0)).toBeNull()
    expect(await verifyTicketLink(secret, newK, c.deps.now(), g)).toMatchObject({ ticketId: t.id })
    const ex = await exchangeLink(c, t.number, newK)
    expect(ex.status).toBe(200)
    const old = await exchangeLink(c, t.number, oldK)
    expect([old.status, (await j(old)).error.code]).toEqual([403, 'LINK_INVALID'])
  })

  test('the resolved mail quotes the resolving reply; a PATCH resolve has no quote', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    await c.db.updateTable('users').set({ locale: 'en' }).where('id', '=', c.user.userId).execute()
    const a = await c.create('Reply and resolve')
    await coalesceNotifications(c.deps)
    await c.reply(c.agent, a.number, 'Fixed it: **cleared** the cache', { setStatus: 'resolved' })
    await coalesceNotifications(c.deps)
    const quoted = must((await c.mailsTo(c.user.userId)).find((m) => m.kind === 'ticket_resolved'))
    expect(quoted.textBody).toContain('Fixed it: cleared the cache')
    expect(quoted.textBody).toMatch(/wrote:/)
    expect(quoted.htmlBody).toContain('<blockquote>')
    expect(quoted.htmlBody).toContain('Fixed it: cleared the cache')
    expect(quoted.textBody).not.toContain('(attachments only)')
    expect(quoted.textBody).not.toMatch(/\*\*|\]\(/)
    expect(quoted.textBody).toMatch(/: https:\/\/tickets\.test\/t\/\d+\?k=/)

    const b = await c.create('Patch resolve')
    await coalesceNotifications(c.deps)
    const r = await c.req(c.agent, 'PATCH', `/api/agent/tickets/${b.number}`, {
      status: 'resolved',
    })
    expect(r.status).toBe(200)
    await coalesceNotifications(c.deps)
    const plain = must(
      (await c.mailsTo(c.user.userId)).find(
        (m) => m.kind === 'ticket_resolved' && m.ticketId === b.id,
      ),
    )
    expect(plain.htmlBody).not.toContain('<blockquote>')
    expect(plain.textBody).not.toMatch(/wrote:|^>/m)
    expect(plain.textBody).not.toContain('(attachments only)')
    expect(plain.textBody).toContain('is now marked as')
  })

  test('sla warning, reopen and automation mails: labels, the system as actor, their switches', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    await c.db.updateTable('users').set({ locale: 'en' }).execute()
    const r = await c.req(c.user, 'POST', '/api/tickets', {
      subject: 'Urgent help',
      categoryId: (await c.db.selectFrom('categories').select('id').executeTakeFirstOrThrow()).id,
      body: 'first',
      priority: 'urgent',
    })
    expect(r.status).toBe(201)
    const t = (await j(r)) as { id: string; number: number }
    await coalesceNotifications(c.deps)
    const before = (await c.mailsTo(c.agent.userId)).length

    // urgent: first response due in 60 minutes, so inside the warning window right away
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
    await coalesceNotifications(c.deps)
    const warn = must((await c.mailsTo(c.agent.userId))[before])
    expect(warn.kind).toBe('sla_warning')
    expect(warn.subject).toBe(
      `[Help Desk] SLA warning on ticket #${String(t.number).padStart(6, '0')}: Urgent help`,
    )
    expect(warn.textBody).toContain('The first response deadline of ticket')
    expect(warn.textBody).not.toContain('already overdue')
    expect(warn.textBody).toMatch(new RegExp(`https://tickets\\.test/agent/t/${t.number}\\?k=`))
    expect(warn.htmlBody).toContain(MAIL_FOOTERS.staff.en)
    const unsub = warn.headers['List-Unsubscribe']?.match(/t=([A-Za-z0-9_-]+)>$/)
    expect(await verifyUnsubscribe(c.deps.env.APP_SECRET, must(unsub?.[1]))).toEqual({
      userId: c.agent.userId,
      pref: 'slaWarning',
    })

    // overdue: the conditional section shows
    await c.db.updateTable('tickets').set({ slaWarnedAt: null }).where('id', '=', t.id).execute()
    c.advance(2 * 60 * MIN)
    expect(await slaWarnings(c.deps)).toEqual({ processed: 1 })
    await coalesceNotifications(c.deps)
    expect(must((await c.mailsTo(c.agent.userId)).at(-1)).textBody).toContain(
      'This ticket is already overdue',
    )

    // reopen: a user_replied mail with no quote to show
    await c.reply(c.agent, t.number, 'fixed', { setStatus: 'resolved' })
    await coalesceNotifications(c.deps)
    expect((await c.req(c.user, 'POST', `/api/tickets/${t.number}/reopen`)).status).toBe(200)
    await coalesceNotifications(c.deps)
    const reopened = must((await c.mailsTo(c.agent.userId)).at(-1))
    expect(reopened.kind).toBe('user_replied')
    expect(reopened.textBody).toContain('(reopened the ticket)')
    expect(reopened.textBody).not.toContain('(attachments only)')

    // automation: the system is named as the actor. The info request is left unmailed on
    // purpose, so it and the automatic resolution form one digest.
    await c.reply(c.agent, t.number, 'need logs', { setStatus: 'waiting_user' })
    c.advance(8 * 24 * 60 * MIN)
    await c.setNotif({ coalesceSeconds: 600 })
    expect(await autoResolve(c.deps)).toEqual({ processed: 1 })
    c.advance(11 * MIN)
    await coalesceNotifications(c.deps)
    const digest = must((await c.mailsTo(c.user.userId)).at(-1))
    expect(digest.kind).toBe('digest')
    expect(digest.textBody).toContain('System · marked the ticket as resolved')
  })

  test('the automatic assignment mail names the system, not the requester', async () => {
    const c = await setup({ coalesceSeconds: 0 })
    await c.db.updateTable('users').set({ locale: 'en' }).execute()
    await c.db
      .insertInto('settings')
      .values({
        key: 'automation',
        valueJson: JSON.stringify({
          autoResolveDays: 7,
          autoCloseDays: 7,
          autoAssign: 'round_robin',
        }),
        updatedAt: c.deps.now(),
      })
      .execute()
    await c.create('Routed')
    await coalesceNotifications(c.deps)
    const mail = must((await c.mailsTo(c.agent.userId)).at(-1))
    expect(mail.kind).toBe('ticket_assigned')
    expect(mail.textBody).toContain('System assigned ticket')
  })

  test('retries with backoff and fails on the 6th failed send', async () => {
    const c = await setup()
    const id = await pendingRow(c)
    c.setRespond(() =>
      Response.json({ message: `upstream broke for key ${API_KEY}` }, { status: 500 }),
    )
    const offsets: number[] = []
    // MAX_ATTEMPTS sends in all, the first included: waits of 2…32 minutes in between
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const res = await deliverOutbox(c.deps)
      const row = await rowById(c, id)
      expect(row.attempts).toBe(i)
      if (i < MAX_ATTEMPTS) {
        expect(res).toEqual({ sent: 0, retried: 1, failed: 0 })
        expect(row.status).toBe('pending')
        offsets.push((must(row.nextAttemptAt) - c.now()) / MIN)
        // not due yet
        c.setTime(must(row.nextAttemptAt) - 1)
        expect(await deliverOutbox(c.deps)).toEqual({ sent: 0, retried: 0, failed: 0 })
        c.setTime(must(row.nextAttemptAt))
      } else {
        expect(res).toEqual({ sent: 0, retried: 0, failed: 1 })
        expect(row.status).toBe('failed')
        expect(row.nextAttemptAt).toBeNull()
      }
    }
    expect(offsets).toEqual([2, 4, 8, 16, 32])
    const failed = await rowById(c, id)
    expect(failed.lastError).toContain('resend rejected the message (500')
    expect(failed.lastError).not.toContain(API_KEY)
    expect(must(failed.lastError).length).toBeLessThanOrEqual(500)

    // admin resend → pending again, then sent
    const admin = await loginAs(c, { id: 99, email: 'admin@x.com', role: 'admin' })
    const r = await c.req(admin, 'POST', `/api/admin/email/outbox/${id}/resend`)
    expect(r.status).toBe(200)
    expect(await j(r)).toMatchObject({ id, status: 'pending', attempts: 0, nextAttemptAt: c.now() })
    c.setRespond(() => Response.json({ id: 'prov-1' }))
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 1, retried: 0, failed: 0 })
    const sent = await rowById(c, id)
    expect(sent).toMatchObject({ status: 'sent', providerMessageId: 'prov-1', lastError: null })
    expect(Number(sent.sentAt)).toBe(c.now())
    const audit = await c.db
      .selectFrom('auditLogs')
      .selectAll()
      .where('action', '=', 'email.outbox.resend')
      .execute()
    expect(audit.map((a) => a.targetId)).toEqual([id])
  })

  test('the 6th failed send fails the row; the 5th waits 32 minutes', async () => {
    const c = await setup()
    const id = await pendingRow(c, { attempts: 5 })
    c.setRespond(() => Response.json({ message: 'down' }, { status: 503 }))
    await deliverOutbox(c.deps)
    expect(await rowById(c, id)).toMatchObject({
      status: 'failed',
      attempts: 6,
      nextAttemptAt: null,
    })
    const id2 = await pendingRow(c, { attempts: 4 })
    await deliverOutbox(c.deps)
    const row = await rowById(c, id2)
    expect(row).toMatchObject({ status: 'pending', attempts: 5 })
    expect((must(row.nextAttemptAt) - c.now()) / MIN).toBe(32)
  })

  test('an overlapping run never re-sends a row another run already rescheduled', async () => {
    const c = await setup()
    const id = await pendingRow(c)
    c.setRespond(() => Response.json({ message: 'down' }, { status: 503 }))
    let inner: { sent: number; retried: number; failed: number } | undefined
    const outer = await deliverOutbox(
      c.deps,
      {},
      {
        // run B selects, claims, fails and reschedules the row between A's select and A's claim
        afterSelect: async () => {
          inner = await deliverOutbox(c.deps)
        },
      },
    )
    expect(inner).toEqual({ sent: 0, retried: 1, failed: 0 })
    expect(outer).toEqual({ sent: 0, retried: 0, failed: 0 })
    expect(c.calls).toHaveLength(1)
    expect(await rowById(c, id)).toMatchObject({ status: 'pending', attempts: 1 })
  })

  test('permanent errors fail fast', async () => {
    const c = await setup()
    const id = await pendingRow(c)
    c.setRespond(() => Response.json({ message: 'invalid to' }, { status: 422 }))
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 0, retried: 0, failed: 1 })
    expect(await rowById(c, id)).toMatchObject({ status: 'failed', attempts: 1 })

    // a stored provider this runtime cannot use pauses delivery (R15): nothing is failed
    await c.setEmail({ provider: 'cloudflare' })
    const a = await pendingRow(c)
    const b = await pendingRow(c)
    // (createTestContext wires no cloudflareSend)
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 0, retried: 0, failed: 0 })
    expect(await rowById(c, a)).toMatchObject({
      status: 'pending',
      attempts: 0,
      lastError: 'transport not available in this runtime',
    })
    expect(await rowById(c, b)).toMatchObject({ status: 'pending', attempts: 0, lastError: null })
  })

  async function healthEmail(c: Awaited<ReturnType<typeof setup>>) {
    const r = await c.app.request('/healthz')
    expect(r.status).toBe(200)
    return (await j(r)).email as string
  }

  async function useSmtp(c: Awaited<ReturnType<typeof setup>>, port: number, password: string) {
    await c.setEmail({
      provider: 'smtp',
      smtp: {
        host: '127.0.0.1',
        port,
        secure: 'none',
        username: SMTP_USER,
        passwordSealed: await sealSecret(c.deps.env.APP_SECRET, password),
      },
    })
  }

  test('an SMTP auth failure pauses delivery without consuming attempts', async () => {
    const c = await setup()
    const { port, rec } = await startSmtp()
    await useSmtp(c, port, 'wrong-password')
    const a = await pendingRow(c, { attempts: 2 })
    const b = await pendingRow(c)
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 0, retried: 0, failed: 0 })
    // stopped after the first row: one AUTH attempt, the second row never claimed
    expect(rec.auths).toBe(1)
    const ra = await rowById(c, a)
    expect(ra).toMatchObject({ status: 'pending', attempts: 2, leaseUntil: null })
    expect(ra.lastError).toMatch(/authentication failed \(535/)
    expect(must(ra.nextAttemptAt) - c.now()).toBe(MIN)
    expect(await rowById(c, b)).toMatchObject({ status: 'pending', attempts: 0, lastError: null })
    expect(await healthEmail(c)).toBe('failing')
    const stored = await c.db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'email_health')
      .executeTakeFirstOrThrow()
    expect(JSON.parse(stored.valueJson).lastError).toMatch(/authentication failed/)
    expect(stored.valueJson).not.toContain('wrong-password')

    // fixed config: the next run sends both
    await useSmtp(c, port, SMTP_PASS)
    c.advance(MIN)
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 2, retried: 0, failed: 0 })
    expect(rec.mails.sort()).toEqual(['u@x.com', 'u@x.com'])
    expect(await rowById(c, a)).toMatchObject({ status: 'sent', attempts: 2 })
    expect(await healthEmail(c)).toBe('ok')
  })

  test('a Resend 401 pauses delivery without consuming attempts', async () => {
    const c = await setup()
    const a = await pendingRow(c)
    const b = await pendingRow(c)
    c.setRespond(() => Response.json({ message: 'API key is invalid' }, { status: 401 }))
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 0, retried: 0, failed: 0 })
    expect(c.calls).toHaveLength(1)
    for (const id of [a, b]) {
      expect(await rowById(c, id)).toMatchObject({ status: 'pending', attempts: 0 })
    }
    expect(await healthEmail(c)).toBe('failing')
    // each run tries one row only: the paused one is due again in a minute, so this run tries b
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 0, retried: 0, failed: 0 })
    expect(c.calls).toHaveLength(2)
    expect(await rowById(c, b)).toMatchObject({ status: 'pending', attempts: 0 })
    c.setRespond(() => Response.json({ id: 'ok' }))
    c.advance(MIN)
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 2, retried: 0, failed: 0 })
    expect(await healthEmail(c)).toBe('ok')
  })

  test('a 550 at RCPT fails only that row; the run goes on', async () => {
    const c = await setup()
    const { port, rec } = await startSmtp()
    await useSmtp(c, port, SMTP_PASS)
    const bad = await pendingRow(c, { toEmail: 'reject@x.com', nextAttemptAt: c.now() - 1 })
    const good = await pendingRow(c)
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 1, retried: 0, failed: 1 })
    expect(await rowById(c, bad)).toMatchObject({ status: 'failed', attempts: 1 })
    expect((await rowById(c, bad)).lastError).toContain('550')
    expect(await rowById(c, good)).toMatchObject({ status: 'sent' })
    expect(rec.mails).toEqual(['u@x.com'])
  })

  test('resend all failed re-queues every failed row with one audit entry', async () => {
    const c = await setup()
    const admin = await loginAs(c, { id: 99, email: 'admin@x.com', role: 'admin' })
    const failedIds: string[] = []
    for (let i = 0; i < 60; i++) {
      failedIds.push(await pendingRow(c, { status: 'failed', attempts: 6, nextAttemptAt: null }))
    }
    const sent = await pendingRow(c, { status: 'sent', sentAt: c.now() })
    const sending = await pendingRow(c, { status: 'sending', leaseUntil: c.now() + MIN })
    expect((await c.req(c.agent, 'POST', '/api/admin/email/outbox/resend-failed')).status).toBe(403)
    c.advance(1000)
    const r = await c.req(admin, 'POST', '/api/admin/email/outbox/resend-failed')
    expect(r.status).toBe(200)
    expect(await j(r)).toEqual({ count: 60 })
    for (const id of failedIds) {
      expect(await rowById(c, id)).toMatchObject({
        status: 'pending',
        attempts: 0,
        nextAttemptAt: c.now(),
      })
    }
    expect((await rowById(c, sent)).status).toBe('sent')
    expect((await rowById(c, sending)).status).toBe('sending')
    const audit = await c.db
      .selectFrom('auditLogs')
      .selectAll()
      .where('action', '=', 'email.outbox.resend_failed')
      .execute()
    expect(audit).toHaveLength(1)
    expect(JSON.parse(must(audit[0]).dataJson ?? '{}')).toEqual({ count: 60 })
    // nothing left: no audit entry for an empty run
    const again = await c.req(admin, 'POST', '/api/admin/email/outbox/resend-failed')
    expect(await j(again)).toEqual({ count: 0 })
    expect(
      await c.db
        .selectFrom('auditLogs')
        .select('id')
        .where('action', '=', 'email.outbox.resend_failed')
        .execute(),
    ).toHaveLength(1)
  })

  test('resend-failed audit count equals rows actually reset', async () => {
    const c = await setup()
    const admin = await loginAs(c, { id: 99, email: 'admin@x.com', role: 'admin' })
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      ids.push(await pendingRow(c, { status: 'failed', attempts: 6, nextAttemptAt: null }))
    }
    // While the request runs, another admin re-queues one of the rows and it is sent: after any
    // read of the failed rows, before the re-queue.
    let raced = false
    const reads = new Set<unknown>()
    const racer: KyselyPlugin = {
      transformQuery(a) {
        const node = JSON.stringify(a.node)
        if (a.node.kind === 'SelectQueryNode' && node.includes('email_outbox')) reads.add(a.queryId)
        return a.node
      },
      async transformResult(a) {
        if (!raced && reads.has(a.queryId)) {
          raced = true
          await c.db
            .updateTable('emailOutbox')
            .set({ status: 'sent', sentAt: c.now() })
            .where('id', '=', must(ids[0]))
            .execute()
        }
        return a.result
      },
    }
    c.advance(1000)
    const { count } = await resendFailedOutbox(
      { ...c.deps, db: c.db.withPlugin(racer) },
      admin.userId,
    )
    const requeued = (await c.outbox()).filter(
      (r) => ids.includes(r.id) && r.status === 'pending' && Number(r.updatedAt) === c.now(),
    )
    const audit = await c.db
      .selectFrom('auditLogs')
      .select('dataJson')
      .where('action', '=', 'email.outbox.resend_failed')
      .execute()
    expect(audit).toHaveLength(1)
    expect(count).toBe(requeued.length)
    expect(JSON.parse(must(audit[0]).dataJson ?? '{}')).toEqual({ count: requeued.length })
    expect(requeued.length).toBe(raced ? 2 : 3)
    // the oldest RESEND_FAILED_LIMIT rows only, in order: covered by 'resend all failed …'
  })

  test('mail not delivered within 14 days expires instead of being sent; resend restarts it', async () => {
    const c = await setup()
    const admin = await loginAs(c, { id: 99, email: 'admin@x.com', role: 'admin' })
    const old = await pendingRow(c, { createdAt: c.now() - LINK_TTL_MS - 1, attempts: 3 })
    const crashed = await pendingRow(c, {
      status: 'sending',
      leaseUntil: c.now() - 1,
      createdAt: c.now() - LINK_TTL_MS - 1,
    })
    const young = await pendingRow(c, { createdAt: c.now() - LINK_TTL_MS + MIN })
    const later = await pendingRow(c, {
      createdAt: c.now() - LINK_TTL_MS - 1,
      nextAttemptAt: c.now() + 30 * MIN,
    })
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 1, retried: 0, failed: 0 })
    expect(c.calls).toHaveLength(1)
    for (const id of [old, crashed, later]) {
      const row = await rowById(c, id)
      expect(row).toMatchObject({ status: 'failed', nextAttemptAt: null, leaseUntil: null })
      expect(row.lastError).toMatch(/^expired/)
    }
    expect((await rowById(c, old)).attempts).toBe(3)
    expect((await rowById(c, young)).status).toBe('sent')

    // still resendable: a resend starts a new 14-day window
    const r = await c.req(admin, 'POST', `/api/admin/email/outbox/${old}/resend`)
    expect(await j(r)).toMatchObject({ status: 'pending', attempts: 0, createdAt: c.now() })
    const bulk = await c.req(admin, 'POST', '/api/admin/email/outbox/resend-failed')
    expect(await j(bulk)).toEqual({ count: 2 })
    expect(Number((await rowById(c, crashed)).createdAt)).toBe(c.now())
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 3, retried: 0, failed: 0 })
  })

  test('stale sending rows are released', async () => {
    const c = await setup()
    const stale = await pendingRow(c, { status: 'sending', leaseUntil: c.now() - 1 })
    const live = await pendingRow(c, { status: 'sending', leaseUntil: c.now() + MIN })
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 1, retried: 0, failed: 0 })
    expect((await rowById(c, stale)).status).toBe('sent')
    expect((await rowById(c, live)).status).toBe('sending')
  })

  test('disabled config pauses delivery without losing mail', async () => {
    const c = await setup()
    const id = await pendingRow(c)
    await c.setEmail({ enabled: false })
    const before = await rowById(c, id)
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 0, retried: 0, failed: 0 })
    // nothing claimed, nothing written
    expect(await rowById(c, id)).toEqual(before)
    expect(c.calls).toHaveLength(0)

    await c.setEmail()
    c.advance(MIN)
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 1, retried: 0, failed: 0 })
    expect((await rowById(c, id)).status).toBe('sent')
  })

  test('deliver honours the per-run limit, oldest due first', async () => {
    const c = await setup()
    const a = await pendingRow(c, { nextAttemptAt: c.now() - 2 })
    const b = await pendingRow(c, { nextAttemptAt: c.now() - 1 })
    expect(await deliverOutbox(c.deps, { limit: 1 })).toEqual({ sent: 1, retried: 0, failed: 0 })
    expect((await rowById(c, a)).status).toBe('sent')
    expect((await rowById(c, b)).status).toBe('pending')
  })

  test('healthz reports email state without failing ok', async () => {
    const c = await setup()
    const health = async () => {
      const r = await c.app.request('/healthz')
      expect(r.status).toBe(200)
      return j(r)
    }
    await c.setEmail({ enabled: false })
    expect(await health()).toEqual({ ok: true, db: true, storage: true, email: 'disabled' })
    await c.setEmail()
    expect((await health()).email).toBe('ok')

    await pendingRow(c)
    c.setRespond(() => Response.json({ message: 'down' }, { status: 503 }))
    await deliverOutbox(c.deps)
    expect(await health()).toEqual({ ok: true, db: true, storage: true, email: 'failing' })
    // persisted for other processes / isolates
    const stored = await c.db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'email_health')
      .executeTakeFirstOrThrow()
    expect(JSON.parse(stored.valueJson).lastErrorAt).toBe(c.now())

    c.setRespond(() => Response.json({ id: 'ok' }))
    await pendingRow(c)
    await deliverOutbox(c.deps)
    expect((await health()).email).toBe('ok')
  })

  test('healthz: a pending row overdue by more than 10 minutes means failing', async () => {
    const c = await setup()
    const id = await pendingRow(c, { nextAttemptAt: c.now() - 9 * MIN })
    expect(await healthEmail(c)).toBe('ok')
    await c.db
      .updateTable('emailOutbox')
      .set({ nextAttemptAt: c.now() - 10 * MIN - 1 })
      .where('id', '=', id)
      .execute()
    // e.g. the minute cron is missing or the Node scheduler died: nothing ever failed, yet mail is stuck
    expect(await healthEmail(c)).toBe('failing')
    const r = await c.app.request('/healthz')
    expect(r.status).toBe(200)
    expect((await j(r)).ok).toBe(true)
    // rows waiting for their backoff are not overdue
    await deliverOutbox(c.deps)
    expect(await healthEmail(c)).toBe('ok')
    await c.setEmail({ enabled: false })
    await pendingRow(c, { nextAttemptAt: c.now() - 60 * MIN })
    expect(await healthEmail(c)).toBe('disabled')
  })

  test('healthz does not report failing while a backlog drains if a send succeeded in the last 10 minutes', async () => {
    const c = await setup()
    // a backlog: more due mail than a run sends (D1 sends 10 a minute)
    for (let i = 0; i < 3; i++) await pendingRow(c)
    c.advance(9 * MIN)
    expect(await deliverOutbox(c.deps, { limit: 1 })).toMatchObject({ sent: 1 })
    c.advance(2 * MIN)
    // the oldest due row has waited 11 minutes, but mail went out 2 minutes ago: draining
    expect(await healthEmail(c)).toBe('ok')
    c.advance(8 * MIN + 1)
    // nothing sent for more than 10 minutes while mail is overdue: stalled
    expect(await healthEmail(c)).toBe('failing')
  })

  test('healthz: enabled with a secret that cannot be opened means failing', async () => {
    const c = await setup()
    const foreign = await sealSecret('another-app-secret-another-app-secret-00', API_KEY)
    await c.setEmail({ resendApiKeySealed: foreign })
    // no delivery has run yet: the probe itself notices (and caches the answer)
    expect(await healthEmail(c)).toBe('failing')
    expect(await healthEmail(c)).toBe('failing')
    // delivery records why (and pauses: the row is not touched)
    const id = await pendingRow(c)
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 0, retried: 0, failed: 0 })
    expect(await rowById(c, id)).toMatchObject({ status: 'pending', attempts: 0 })
    const stored = await c.db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'email_health')
      .executeTakeFirstOrThrow()
    expect(JSON.parse(stored.valueJson).lastError).toContain('cannot be opened')
    // re-entered: ok again once delivery succeeds
    await c.setEmail()
    expect(await deliverOutbox(c.deps)).toEqual({ sent: 1, retried: 0, failed: 0 })
    expect(await healthEmail(c)).toBe('ok')
    // disabled wins over everything
    await c.setEmail({ enabled: false, resendApiKeySealed: foreign })
    expect(await healthEmail(c)).toBe('disabled')
  })

  test('admin outbox list filters, pages and resends', async () => {
    const c = await setup()
    const admin = await loginAs(c, { id: 99, email: 'admin@x.com', role: 'admin' })
    const t = await c.create()
    const ids: string[] = []
    for (const status of ['failed', 'sent', 'pending', 'sending']) {
      c.advance(1000)
      ids.push(await pendingRow(c, { status, ticketId: t.id, kind: 'digest' }))
    }
    const list = async (q: string) => {
      const r = await c.req(admin, 'GET', `/api/admin/email/outbox${q}`)
      expect(r.status).toBe(200)
      return j(r)
    }
    const all = await list('?status=&page=1&pageSize=20')
    expect(all.total).toBe(4)
    // newest first
    expect(all.items.map((x: { id: string }) => x.id)).toEqual([...ids].reverse())
    expect(all.items[0]).toEqual({
      id: ids[3],
      toEmail: 'u@x.com',
      subject: 'Hello',
      kind: 'digest',
      ticketNumber: t.number,
      status: 'sending',
      attempts: 0,
      lastError: null,
      nextAttemptAt: expect.any(Number),
      createdAt: expect.any(Number),
      sentAt: null,
    })
    expect((await list('')).total).toBe(4)
    const failed = await list('?status=failed')
    expect(failed.total).toBe(1)
    expect(failed.items[0].id).toBe(ids[0])
    const page2 = await list('?page=2&pageSize=3')
    expect(page2.total).toBe(4)
    expect(page2.items.map((x: { id: string }) => x.id)).toEqual([ids[0]])
    expect((await c.req(admin, 'GET', '/api/admin/email/outbox?status=bogus')).status).toBe(400)
    expect((await c.req(admin, 'GET', '/api/admin/email/outbox?page=10001')).status).toBe(400)

    // a row being sent right now is left alone (no-op, current state returned)
    const busy = await c.req(admin, 'POST', `/api/admin/email/outbox/${ids[3]}/resend`)
    expect(busy.status).toBe(200)
    expect(await j(busy)).toMatchObject({ id: ids[3], status: 'sending' })
    // sent rows can be sent again
    const again = await c.req(admin, 'POST', `/api/admin/email/outbox/${ids[1]}/resend`)
    expect(await j(again)).toMatchObject({ status: 'pending', attempts: 0, sentAt: null })
    const missing = await c.req(admin, 'POST', `/api/admin/email/outbox/${uuidv7()}/resend`)
    expect(missing.status).toBe(404)
    expect((await j(missing)).error.code).toBe('OUTBOX_NOT_FOUND')
    const audits = await c.db
      .selectFrom('auditLogs')
      .select('targetId')
      .where('action', '=', 'email.outbox.resend')
      .execute()
    expect(audits.map((a) => a.targetId)).toEqual([ids[1]])

    // staff who are not admins cannot see the outbox
    expect((await c.req(c.agent, 'GET', '/api/admin/email/outbox')).status).toBe(403)
  })
})
