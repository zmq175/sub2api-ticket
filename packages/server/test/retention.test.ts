import { OUTBOX_STATUSES } from '@sub2api-ticket/shared'
import { CompiledQuery } from 'kysely'
import { afterAll, describe, expect, test } from 'vitest'
import { purgeOrphanAttachments } from '../src/domain/attachments'
import {
  closedAttachmentsQuery,
  purgeRetention,
  putRetentionSettings,
  RETENTION_BATCH,
  RETENTION_CURSOR_KEY,
  retentionDeletes,
} from '../src/domain/retention'
import { uuidv7 } from '../src/ids'
import { createMemoryStore } from '../src/storage/memory'
import type { BlobStore } from '../src/storage/types'
import { makePng } from './attachment-fixtures'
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

const DAY = 86_400_000

/** A memory store whose `check()` can be made to fail, and which records deletes. */
function flakyStore() {
  const mem = createMemoryStore()
  const deletes: string[] = []
  let down = false
  const store: BlobStore = {
    kind: mem.kind,
    put: (...a) => mem.put(...a),
    get: (k) => mem.get(k),
    delete: async (k) => {
      deletes.push(k)
      return mem.delete(k)
    },
    check: async () => {
      if (down) throw new Error('storage is down')
    },
  }
  return {
    store,
    mem,
    deletes,
    setDown: (v: boolean) => {
      down = v
    },
  }
}

describe.each(dialectsUnderTest())('data retention (%s)', (d) => {
  async function setup() {
    const s = flakyStore()
    const c = await createTestContext({ dialect: d, storage: s.store })
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 12, email: 'a@x.com', role: 'agent' })
    const admin = await loginAs(c, { id: 14, email: 'adm@x.com', role: 'admin' })
    const categoryId = await seedCategory(c)
    const req = (who: { session: string }, method: string, path: string, body?: unknown) =>
      c.app.request(path, {
        method,
        headers: { authorization: `Bearer ${who.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    // the domain call: sessions do not outlive the 31 days some tests advance the clock by
    const setRetention = (v: {
      outboxDays: number
      auditDays: number
      closedAttachmentDays: number
    }) => putRetentionSettings(c.deps, admin.userId, v)
    let pad = 0
    /** A ticket by `user` whose first message carries one uploaded image. */
    const ticketWithImage = async () => {
      const up = await c.app.request('/api/attachments', {
        method: 'POST',
        headers: { authorization: `Bearer ${user.session}` },
        body: makePng(pad++) as BodyInit,
      })
      expect(up.status).toBe(201)
      const att = (await j(up)) as { id: string }
      const r = await req(user, 'POST', '/api/tickets', {
        subject: 'Help',
        categoryId,
        body: 'b',
        attachmentIds: [att.id],
      })
      expect(r.status).toBe(201)
      const t = await j(r)
      const row = await c.db
        .selectFrom('attachments')
        .selectAll()
        .where('id', '=', att.id)
        .executeTakeFirstOrThrow()
      return { number: t.number as number, ticketId: t.id as string, att: row }
    }
    const close = async (number: number) => {
      // a fresh session: the clock may have moved past the first one's lifetime
      const u = await loginAs(c, { id: 10, email: 'u@x.com' })
      expect((await req(u, 'POST', `/api/tickets/${number}/close`)).status).toBe(200)
    }
    const outbox = async (status: string, ageDays: number) => {
      const id = uuidv7()
      const at = c.deps.now() - ageDays * DAY
      await c.db
        .insertInto('emailOutbox')
        .values({
          id,
          kind: 'agent_replied',
          ticketId: null,
          recipientId: user.userId,
          toEmail: 'u@x.com',
          locale: 'en',
          subject: 's',
          textBody: 't',
          htmlBody: '<p>h</p>',
          headersJson: '{}',
          status,
          attempts: 0,
          nextAttemptAt: at,
          leaseUntil: null,
          lastError: null,
          providerMessageId: null,
          createdAt: at,
          sentAt: status === 'sent' ? at : null,
          updatedAt: at,
        })
        .execute()
      return id
    }
    const event = async (ticketId: string, outboxId: string | null, ageDays: number) => {
      const id = uuidv7()
      await c.db
        .insertInto('notificationEvents')
        .values({
          id,
          ticketId,
          recipientId: user.userId,
          kind: 'agent_replied',
          actorId: null,
          messageId: null,
          payloadJson: null,
          createdAt: c.deps.now() - ageDays * DAY,
          outboxId,
        })
        .execute()
      return id
    }
    const audit = async (ageDays: number) => {
      const id = uuidv7()
      await c.db
        .insertInto('auditLogs')
        .values({
          id,
          actorId: null,
          action: 'ticket.update',
          targetType: 'ticket',
          targetId: 'x',
          dataJson: null,
          createdAt: c.deps.now() - ageDays * DAY,
        })
        .execute()
      return id
    }
    const ids = async (table: 'emailOutbox' | 'notificationEvents' | 'auditLogs') =>
      (await c.db.selectFrom(table).select('id').execute()).map((r) => r.id).sort()
    return {
      ...c,
      s,
      user,
      agent,
      admin,
      req,
      setRetention,
      ticketWithImage,
      close,
      outbox,
      event,
      audit,
      ids,
    }
  }

  test('outbox rows sent/failed older than outboxDays are deleted, pending/sending never', async () => {
    const c = await setup()
    await c.setRetention({ outboxDays: 7, auditDays: 0, closedAttachmentDays: 0 })
    await c.db.deleteFrom('emailOutbox').execute()
    const keep = [
      await c.outbox('pending', 400),
      await c.outbox('sending', 400),
      await c.outbox('sent', 6),
      await c.outbox('failed', 6),
    ]
    await c.outbox('sent', 8)
    await c.outbox('failed', 30)
    const r = await purgeRetention(c.deps)
    expect(r).toMatchObject({ outbox: 2 })
    expect(await c.ids('emailOutbox')).toEqual(keep.sort())
  })

  test("notification events with outbox_id set (incl. 'skipped') older than outboxDays are deleted, unclaimed never", async () => {
    const c = await setup()
    const t = await c.ticketWithImage()
    await c.setRetention({ outboxDays: 7, auditDays: 0, closedAttachmentDays: 0 })
    await c.db.deleteFrom('notificationEvents').execute()
    const keep = [
      await c.event(t.ticketId, null, 400), // unclaimed: never
      await c.event(t.ticketId, 'skipped', 6),
      await c.event(t.ticketId, uuidv7(), 6),
    ]
    await c.event(t.ticketId, 'skipped', 8)
    await c.event(t.ticketId, uuidv7(), 8)
    const r = await purgeRetention(c.deps)
    expect(r).toMatchObject({ events: 2 })
    expect(await c.ids('notificationEvents')).toEqual(keep.sort())
  })

  test('outboxDays = 0 keeps every outbox row and event', async () => {
    const c = await setup()
    const t = await c.ticketWithImage()
    await c.setRetention({ outboxDays: 0, auditDays: 0, closedAttachmentDays: 0 })
    await c.outbox('sent', 4000)
    await c.event(t.ticketId, 'skipped', 4000)
    const before = [await c.ids('emailOutbox'), await c.ids('notificationEvents')]
    expect(await purgeRetention(c.deps)).toEqual({
      events: 0,
      outbox: 0,
      audit: 0,
      attachments: 0,
      storageDown: 0,
    })
    expect([await c.ids('emailOutbox'), await c.ids('notificationEvents')]).toEqual(before)
  })

  test('auditDays = 0 keeps everything; 30 deletes older', async () => {
    const c = await setup()
    // the default keeps the audit log forever
    const old = await c.audit(4000)
    expect(await purgeRetention(c.deps)).toMatchObject({ audit: 0 })
    expect(await c.ids('auditLogs')).toContain(old)

    await c.setRetention({ outboxDays: 90, auditDays: 30, closedAttachmentDays: 0 })
    const young = await c.audit(29)
    const r = await purgeRetention(c.deps)
    const left = await c.ids('auditLogs')
    expect(left).not.toContain(old)
    expect(left).toContain(young)
    // the login/settings rows written just now stay too
    const n = await c.db
      .selectFrom('auditLogs')
      .select('id')
      .where('createdAt', '<', c.deps.now() - 30 * DAY)
      .execute()
    expect(n).toEqual([])
    expect(r.audit).toBe(1)
  })

  test('at most RETENTION_BATCH (500) rows per table per run', async () => {
    expect(RETENTION_BATCH).toBe(500)
    const c = await setup()
    const t = await c.ticketWithImage()
    await c.setRetention({ outboxDays: 7, auditDays: 30, closedAttachmentDays: 0 })
    await c.db.deleteFrom('emailOutbox').execute()
    await c.db.deleteFrom('notificationEvents').execute()
    await c.db.deleteFrom('auditLogs').execute()
    const old = c.deps.now() - 100 * DAY
    const rows = Array.from({ length: 501 }, (_, i) => i)
    // ≤ 100 bound parameters per statement (D1); fine for SQLite/PG too.
    for (let i = 0; i < rows.length; i += 10) {
      const part = rows.slice(i, i + 10)
      await c.db
        .insertInto('auditLogs')
        .values(
          part.map((x) => ({
            id: uuidv7(),
            actorId: null,
            action: 'ticket.update',
            targetType: 'ticket',
            targetId: String(x),
            dataJson: null,
            createdAt: old + x,
          })),
        )
        .execute()
      await c.db
        .insertInto('notificationEvents')
        .values(
          part.map((x) => ({
            id: uuidv7(),
            ticketId: t.ticketId,
            recipientId: c.user.userId,
            kind: 'agent_replied',
            actorId: null,
            messageId: null,
            payloadJson: null,
            createdAt: old + x,
            outboxId: 'skipped',
          })),
        )
        .execute()
      await c.db
        .insertInto('emailOutbox')
        .values(
          part.map((x) => ({
            id: uuidv7(),
            kind: 'agent_replied',
            ticketId: null,
            recipientId: c.user.userId,
            toEmail: 'u@x.com',
            locale: 'en',
            subject: 's',
            textBody: 't',
            htmlBody: 'h',
            headersJson: '{}',
            status: 'sent',
            nextAttemptAt: null,
            leaseUntil: null,
            lastError: null,
            providerMessageId: null,
            createdAt: old + x,
            sentAt: old + x,
            updatedAt: old + x,
          })),
        )
        .execute()
    }
    expect(await purgeRetention(c.deps)).toMatchObject({ events: 500, outbox: 500, audit: 500 })
    // oldest first: the youngest row of each table is the one left
    for (const table of ['emailOutbox', 'notificationEvents', 'auditLogs'] as const) {
      const left = await c.db.selectFrom(table).select('createdAt').execute()
      expect(left.map((r) => Number(r.createdAt))).toEqual([old + 500])
    }
    expect(await purgeRetention(c.deps)).toMatchObject({ events: 1, outbox: 1, audit: 1 })
  })

  test('closedAttachmentDays purges blobs of tickets closed longer ago, sets purged_at, DTO has url null; open tickets untouched; storage.check failure skips the run', async () => {
    const c = await setup()
    const closedOld = await c.ticketWithImage()
    const closedYoung = await c.ticketWithImage()
    const open = await c.ticketWithImage()
    await c.close(closedOld.number)
    c.advance(20 * DAY)
    await c.close(closedYoung.number)
    c.advance(11 * DAY) // closedOld: 31 days, closedYoung: 11 days, open: 31 days old
    await c.setRetention({ outboxDays: 90, auditDays: 0, closedAttachmentDays: 30 })

    // storage down: nothing is touched, the run reports it
    c.s.setDown(true)
    expect(await purgeRetention(c.deps)).toMatchObject({ attachments: 0, storageDown: 1 })
    expect(c.s.deletes).toEqual([])
    c.s.setDown(false)

    expect(await purgeRetention(c.deps)).toMatchObject({ attachments: 1, storageDown: 0 })
    expect(c.s.deletes).toEqual([closedOld.att.storageKey])
    expect(await c.s.mem.get(closedOld.att.storageKey)).toBeNull()
    const purged = await c.db
      .selectFrom('attachments')
      .select(['id', 'purgedAt'])
      .orderBy('id')
      .execute()
    expect(purged.find((r) => r.id === closedOld.att.id)?.purgedAt).toBe(c.deps.now())
    for (const t of [closedYoung, open]) {
      expect(purged.find((r) => r.id === t.att.id)?.purgedAt).toBeNull()
      expect(await c.s.mem.get(t.att.storageKey)).not.toBeNull()
    }

    // DTO: the row stays, without a URL
    const user = await loginAs(c, { id: 10, email: 'u@x.com' })
    const detail = await j(await c.req(user, 'GET', `/api/tickets/${closedOld.number}`))
    expect(detail.messages[0].attachments).toEqual([
      expect.objectContaining({
        id: closedOld.att.id,
        url: null,
        expiresAt: null,
        purgedAt: c.deps.now(),
      }),
    ])
    const live = await j(await c.req(user, 'GET', `/api/tickets/${open.number}`))
    expect(live.messages[0].attachments[0]).toMatchObject({ purgedAt: null })
    expect(live.messages[0].attachments[0].url).toMatch(/^\/api\/files\//)

    // a second run finds nothing more
    expect(await purgeRetention(c.deps)).toMatchObject({ attachments: 0 })
    expect(c.s.deletes).toHaveLength(1)
  })

  test('a row whose storage_key points at a backup segment never deletes that object', async () => {
    const c = await setup()
    const t = await c.ticketWithImage()
    await c.close(t.number)
    c.advance(31 * DAY)
    const segment = 'backups/0190a5c0-0000-7000-8000-000000000001/00000.part'
    await c.s.mem.put(segment, new Uint8Array([9, 9, 9]), 'application/octet-stream')
    await c.db
      .updateTable('attachments')
      .set({ storageKey: segment })
      .where('id', '=', t.att.id)
      .execute()
    await c.setRetention({ outboxDays: 90, auditDays: 0, closedAttachmentDays: 30 })
    const r = await purgeRetention(c.deps)
    expect(c.s.deletes).toEqual([])
    expect(await c.s.mem.get(segment)).not.toBeNull()
    // marked, so it does not block later runs; never counted as purged
    expect(r.attachments).toBe(0)
    const row = await c.db
      .selectFrom('attachments')
      .select('purgedAt')
      .where('id', '=', t.att.id)
      .executeTakeFirstOrThrow()
    expect(row.purgedAt).toBe(c.deps.now())
    expect(
      c.logs.some((l) => l.includes('non-attachment storage key') && l.includes(segment)),
    ).toBe(true)
    expect(await purgeRetention(c.deps)).toMatchObject({ attachments: 0 })
    expect(c.s.deletes).toEqual([])
  })

  test('a blob delete failure leaves the row unpurged so the next run retries', async () => {
    const c = await setup()
    const t = await c.ticketWithImage()
    await c.close(t.number)
    c.advance(31 * DAY)
    await c.setRetention({ outboxDays: 90, auditDays: 0, closedAttachmentDays: 30 })
    const del = c.s.store.delete
    c.s.store.delete = async () => {
      throw new Error('delete failed')
    }
    expect(await purgeRetention(c.deps)).toMatchObject({ attachments: 0 })
    const row = () =>
      c.db
        .selectFrom('attachments')
        .select('purgedAt')
        .where('id', '=', t.att.id)
        .executeTakeFirstOrThrow()
    expect((await row()).purgedAt).toBeNull()
    c.s.store.delete = del
    expect(await purgeRetention(c.deps)).toMatchObject({ attachments: 1 })
    expect((await row()).purgedAt).not.toBeNull()
  })

  test('the closed-file scan reads a bounded window per run from a stored cursor: old files of open tickets do not stop it', async () => {
    const c = await setup()
    // three old images on tickets that never close (auto-close off), then one on a closed ticket
    const open: Awaited<ReturnType<typeof c.ticketWithImage>>[] = []
    for (let i = 0; i < 3; i++) {
      open.push(await c.ticketWithImage())
      c.advance(1000)
    }
    const closed = await c.ticketWithImage()
    await c.close(closed.number)
    c.advance(31 * DAY)
    await c.setRetention({ outboxDays: 90, auditDays: 0, closedAttachmentDays: 30 })
    const run = () => purgeRetention(c.deps, { attachmentScan: 2 })
    const cursor = async () => {
      const row = await c.db
        .selectFrom('settings')
        .select('valueJson')
        .where('key', '=', RETENTION_CURSOR_KEY)
        .executeTakeFirst()
      return row ? (JSON.parse(row.valueJson) as { after: number | null }).after : undefined
    }
    // window 1: open[0], open[1]; window 2: open[1] (again: just before the window's last time),
    // open[2]; window 3: open[2], closed → purged
    expect(await run()).toMatchObject({ attachments: 0 })
    expect(await cursor()).toBe((open[1]?.att.createdAt ?? 0) - 1)
    expect(await run()).toMatchObject({ attachments: 0 })
    expect(await cursor()).toBe((open[2]?.att.createdAt ?? 0) - 1)
    expect(await run()).toMatchObject({ attachments: 1 })
    expect(c.s.deletes).toEqual([closed.att.storageKey])
    // the end of the range: the next pass starts from the oldest file again
    expect(await run()).toMatchObject({ attachments: 0 })
    expect(await cursor()).toBeNull()
    const unpurged = await c.db
      .selectFrom('attachments')
      .select('id')
      .where('purgedAt', 'is', null)
      .execute()
    expect(unpurged.map((r) => r.id).sort()).toEqual(open.map((t) => t.att.id).sort())
  })

  test('the closed-file scan never moves past a file whose delete failed', async () => {
    const c = await setup()
    const first = await c.ticketWithImage()
    await c.close(first.number)
    c.advance(1000)
    const second = await c.ticketWithImage()
    await c.close(second.number)
    c.advance(1000)
    const third = await c.ticketWithImage()
    c.advance(31 * DAY)
    await c.setRetention({ outboxDays: 90, auditDays: 0, closedAttachmentDays: 30 })
    const del = c.s.store.delete
    c.s.store.delete = async (key) => {
      if (key === first.att.storageKey) throw new Error('delete failed')
      return del(key)
    }
    // a full window of two: the second file is purged, the first is kept for the next run
    expect(await purgeRetention(c.deps, { attachmentScan: 2 })).toMatchObject({ attachments: 1 })
    c.s.store.delete = del
    expect(await purgeRetention(c.deps, { attachmentScan: 2 })).toMatchObject({ attachments: 1 })
    expect(c.s.deletes).toEqual([second.att.storageKey, first.att.storageKey])
    const left = await c.db
      .selectFrom('attachments')
      .select('id')
      .where('purgedAt', 'is', null)
      .execute()
    expect(left.map((r) => r.id)).toEqual([third.att.id])
  })

  test('orphan purge skips when storage.check throws', async () => {
    const c = await setup()
    const id = uuidv7()
    const key = `att/2026/01/${id}`
    await c.s.mem.put(key, new Uint8Array([1]), 'image/png')
    await c.db
      .insertInto('attachments')
      .values({
        id,
        uploaderId: c.user.userId,
        ticketId: null,
        messageId: null,
        storageKey: key,
        mime: 'image/png',
        size: 1,
        width: 1,
        height: 1,
        filename: null,
        createdAt: c.deps.now() - 49 * 3600_000,
        linkedAt: null,
      })
      .execute()
    c.s.setDown(true)
    expect(await purgeOrphanAttachments(c.deps)).toEqual({
      deleted: 0,
      failed: 0,
      skipped: 0,
      storageDown: 1,
    })
    expect(
      await c.db.selectFrom('attachments').select('id').where('id', '=', id).executeTakeFirst(),
    ).toEqual({ id })
    expect(await c.s.mem.get(key)).not.toBeNull()
    c.s.setDown(false)
    expect(await purgeOrphanAttachments(c.deps)).toEqual({
      deleted: 1,
      failed: 0,
      skipped: 0,
      storageDown: 0,
    })
  })

  test('retention settings: 0 or the allowed range only; non-admin 403', async () => {
    const c = await setup()
    const get = await c.req(c.admin, 'GET', '/api/admin/settings/retention')
    expect(get.status).toBe(200)
    // owner decisions: delivery log 90 days, audit log forever; attachments kept
    expect(await j(get)).toEqual({ outboxDays: 90, auditDays: 0, closedAttachmentDays: 0 })

    const ok = { outboxDays: 7, auditDays: 30, closedAttachmentDays: 3650 }
    const put = await c.req(c.admin, 'PUT', '/api/admin/settings/retention', ok)
    expect([put.status, await j(put)]).toEqual([200, ok])
    expect(await j(await c.req(c.admin, 'GET', '/api/admin/settings/retention'))).toEqual(ok)
    const zero = { outboxDays: 0, auditDays: 0, closedAttachmentDays: 0 }
    expect((await c.req(c.admin, 'PUT', '/api/admin/settings/retention', zero)).status).toBe(200)

    const audits = await c.db
      .selectFrom('auditLogs')
      .select(['actorId', 'targetId', 'dataJson'])
      .where('action', '=', 'settings.update')
      .execute()
    expect(audits).toEqual([
      { actorId: c.admin.userId, targetId: 'retention', dataJson: '{"key":"retention"}' },
      { actorId: c.admin.userId, targetId: 'retention', dataJson: '{"key":"retention"}' },
    ])

    for (const bad of [
      { ...zero, outboxDays: 6 },
      { ...zero, outboxDays: 3651 },
      { ...zero, auditDays: 29 },
      { ...zero, closedAttachmentDays: 29 },
      { ...zero, outboxDays: 7.5 },
      { outboxDays: 90, auditDays: 0 },
      { ...zero, extra: 1 },
    ]) {
      const r = await c.req(c.admin, 'PUT', '/api/admin/settings/retention', bad)
      expect([JSON.stringify(bad), r.status, (await j(r)).error.code]).toEqual([
        JSON.stringify(bad),
        400,
        'VALIDATION_FAILED',
      ])
    }

    const t = await c.ticketWithImage()
    const scoped = await linkSession(c, { ...t, userId: c.admin.userId })
    for (const [who, code] of [
      [c.agent, 'FORBIDDEN'],
      [c.user, 'FORBIDDEN'],
      [scoped, 'SCOPE_RESTRICTED'],
    ] as const) {
      for (const [method, body] of [
        ['GET', undefined],
        ['PUT', ok],
      ] as const) {
        const r = await c.req(who, method, '/api/admin/settings/retention', body)
        expect([r.status, (await j(r)).error.code]).toEqual([403, code])
      }
    }
  })

  test('reopen race: a ticket changed during a run still loses the selected images; an open ticket is never selected', async () => {
    const c = await setup()
    const closed = await c.ticketWithImage()
    const open = await c.ticketWithImage()
    await c.close(closed.number)
    c.advance(31 * DAY)
    await c.setRetention({ outboxDays: 90, auditDays: 0, closedAttachmentDays: 30 })
    // `closed` is terminal in the app; only a hand edit can reopen it, here between the select
    // and the deletes
    const r = await purgeRetention(c.deps, {
      afterSelect: async () => {
        await c.db
          .updateTable('tickets')
          .set({ status: 'open', closedAt: null })
          .where('id', '=', closed.ticketId)
          .execute()
      },
    })
    expect(r.attachments).toBe(1)
    expect(c.s.deletes).toEqual([closed.att.storageKey])
    const rows = await c.db.selectFrom('attachments').select(['id', 'purgedAt']).execute()
    // purged and marked to match: the file is gone either way
    expect(rows.find((x) => x.id === closed.att.id)?.purgedAt).toBe(c.deps.now())
    // the open ticket's image (31 days old) was never a candidate
    expect(rows.find((x) => x.id === open.att.id)?.purgedAt).toBeNull()
    expect(await c.s.mem.get(open.att.storageKey)).not.toBeNull()
    // and now that both are open, nothing more is selected
    expect(await purgeRetention(c.deps)).toMatchObject({ attachments: 0 })
    expect(c.s.deletes).toHaveLength(1)
  })
})

describe('retention query plans (sqlite)', () => {
  test('every retention statement is an index range, never a table scan', async () => {
    const c = await createTestContext({ dialect: 'sqlite' })
    const now = c.deps.now()
    const s = { outboxDays: 7, auditDays: 30, closedAttachmentDays: 30 }
    const queries = [
      ...retentionDeletes(c.db, s, now).map((d) => [d.kind, d.query] as const),
      ['attachments', closedAttachmentsQuery(c.db, now - 30 * DAY, null, 200)] as const,
      [
        'attachmentsAfter',
        closedAttachmentsQuery(c.db, now - 30 * DAY, now - 60 * DAY, 200),
      ] as const,
    ]
    const plans: Record<string, string[]> = {}
    for (const [name, q] of queries) {
      const r = await c.db.executeQuery<{ detail: string }>(
        CompiledQuery.raw(`EXPLAIN QUERY PLAN ${q.sql}`, [...q.parameters]),
      )
      plans[name] = r.rows.map((x) => x.detail)
    }
    for (const [name, plan] of Object.entries(plans)) {
      expect([name, plan.filter((d) => /^SCAN /.test(d) || /TEMP B-TREE/.test(d))]).toEqual([
        name,
        [],
      ])
    }
    expect(plans.events).toContain(
      'SEARCH notification_events USING INDEX notification_events_created_idx (created_at<?)',
    )
    expect(plans.outbox).toContain(
      'SEARCH email_outbox USING INDEX email_outbox_created_idx (created_at<?)',
    )
    expect(plans.audit).toContain(
      'SEARCH audit_logs USING INDEX audit_logs_created_idx (created_at<?)',
    )
    expect(plans.attachments).toContain(
      'SEARCH attachments USING INDEX attachments_unpurged_created_idx (created_at<?)',
    )
    expect(plans.attachmentsAfter).toContain(
      'SEARCH attachments USING INDEX attachments_unpurged_created_idx (created_at>? AND created_at<?)',
    )
  })
})

describe('outbox statuses (retention coupling)', () => {
  // retentionDeletes keeps outbox rows with `status NOT IN ('pending', 'sending')` and deletes the
  // rest. A new status would be deleted by retention without anyone deciding so: if this fails,
  // decide whether retention may delete rows in the new status and update retentionDeletes.
  test('OUTBOX_STATUSES is exactly pending, sending, sent, failed', () => {
    expect([...OUTBOX_STATUSES]).toEqual(['pending', 'sending', 'sent', 'failed'])
  })
})
