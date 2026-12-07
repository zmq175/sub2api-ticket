// Workers-safe test fixture (Kysely + WebCrypto only). The data set of the cross-platform round trip
// (test/roundtrip.test.ts, test/worker/d1-restore.test.ts, scripts/cloudflare/selftest-local.sh):
// deterministic, the same on SQLite, PostgreSQL and D1, and shaped to hit the awkward parts of every
// path, with a non-trivial row in every table: Chinese and emoji text (attachment file name,
// category, template, JSON columns), quotes, `;` + newline inside strings (statement splitters),
// NULLs, sealed secrets, the `links` row (restore raises its generation), one value far above the
// D1 statement limit (split into UPDATE appends at code point boundaries) and one row whose values
// are each below the limit but together above it.
import { TICKET_STATUSES } from '@sub2api-ticket/shared'
import type { Db } from '../../src/db/schema'
import { sealSecret } from '../../src/security/secret-box'
import { seedOneRowPerTable } from './backup-seed'

export const SEED_T = 1_700_000_000_000
/** The `links` generation stored by the seed (restore must raise it). */
export const SEED_LINK_GENERATION = SEED_T - 1_000
/** About 160 KB of UTF-8: 4-byte emoji and 3-byte CJK around the D1 split points. */
export const SEED_HUGE_BODY = `${'🎫工单'.repeat(16_000)}it's ;\n--done`
/** Two values of ~50 KB each: one INSERT of this row is above 90,000 bytes. */
const MEDIUM = 'm'.repeat(25_000) + '中'.repeat(8_000)
const ODD_TEXT = `你好 👋🏽 it's "quoted"; \\ backslash\nnext line;\n-- not a comment /* nor this */`

/** Seeds `db` (migrated to the latest schema, otherwise empty). `secret` seals the stored secrets. */
export async function seedDataset(db: Db, secret: string): Promise<void> {
  const t = SEED_T
  await seedOneRowPerTable(db, t)
  const category = await db.selectFrom('categories').select('id').executeTakeFirstOrThrow()

  await db
    .insertInto('users')
    .values(
      ['甲', "O'Brien", 'emoji 🙂', 'plain'].map((name, i) => ({
        id: `rt-u${i}`,
        sub2apiUserId: 9_000 + i,
        email: `rt${i}@x.com`,
        username: name,
        sub2apiRole: i === 0 ? 'admin' : 'user',
        status: 'active',
        locale: i % 2 === 0 ? 'zh' : null,
        createdAt: t + i,
        updatedAt: t + i,
      })),
    )
    .execute()
  await db
    .insertInto('teamMembers')
    .values({
      id: 'rt-tm0',
      userId: 'rt-u0',
      sub2apiUserId: 9_000,
      emailLower: 'rt0@x.com',
      role: 'admin',
      createdBy: 'seed-u',
      createdAt: t,
      lastAssignedAt: t + 5,
    })
    .execute()

  let number = 1
  for (const status of TICKET_STATUSES) {
    number++
    await db
      .insertInto('tickets')
      .values({
        id: `rt-t-${status}`,
        number,
        requesterId: `rt-u${number % 4}`,
        subject: `工单 ${status} 🎫 "${status}"`,
        categoryId: category.id,
        priority: number % 2 === 0 ? 'high' : 'low',
        status,
        assigneeId: status === 'open' ? null : 'rt-u0',
        contextJson: status === 'closed' ? null : '{"k":"值","q":"it\'s"}',
        createdAt: t - number,
        updatedAt: t - number,
        lastActivityAt: t - number,
        firstResponseAt: status === 'open' ? null : t - 1,
        resolvedAt: status === 'resolved' || status === 'closed' ? t - 1 : null,
        closedAt: status === 'closed' ? t : null,
        lastUserReplyAt: t - 2,
        lastAgentReplyAt: null,
      })
      .execute()
  }
  await db
    .updateTable('counters')
    .set({ value: number })
    .where('name', '=', 'ticket_number')
    .execute()

  await db
    .insertInto('messages')
    .values([
      {
        id: 'rt-m-odd',
        ticketId: 'rt-t-open',
        authorId: 'rt-u1',
        kind: 'public',
        body: ODD_TEXT,
        eventJson: null,
        createdAt: t - 3,
      },
      {
        id: 'rt-m-huge',
        ticketId: 'rt-t-open',
        authorId: 'rt-u0',
        kind: 'internal',
        body: SEED_HUGE_BODY,
        eventJson: null,
        createdAt: t - 2,
      },
      {
        id: 'rt-m-event',
        ticketId: 'rt-t-closed',
        authorId: null,
        kind: 'event',
        body: '',
        eventJson: '{"type":"status","from":"resolved","to":"closed"}',
        createdAt: t - 1,
      },
    ])
    .execute()
  await db
    .insertInto('tags')
    .values([
      { id: 'rt-tag-a', name: '紧急', nameLower: '紧急', createdAt: t },
      { id: 'rt-tag-b', name: 'VIP 🙂', nameLower: 'vip 🙂', createdAt: t },
    ])
    .execute()
  await db
    .insertInto('ticketTags')
    .values([
      { ticketId: 'rt-t-open', tagId: 'rt-tag-a' },
      { ticketId: 'rt-t-open', tagId: 'rt-tag-b' },
      { ticketId: 'rt-t-closed', tagId: 'rt-tag-a' },
    ])
    .execute()
  await db
    .insertInto('cannedReplies')
    .values({
      id: 'rt-cr-team',
      ownerId: null,
      title: '团队',
      body: ODD_TEXT,
      createdBy: 'rt-u0',
      createdAt: t,
      updatedAt: t,
    })
    .execute()
  await db
    .insertInto('emailOutbox')
    .values({
      id: 'rt-eo-big',
      kind: 'reply',
      ticketId: 'rt-t-open',
      recipientId: 'rt-u1',
      toEmail: 'rt1@x.com',
      locale: 'zh',
      subject: '回复 🎫',
      textBody: MEDIUM,
      htmlBody: `<p>${MEDIUM}</p>`,
      headersJson: '{"X-Ticket":"rt-t-open"}',
      status: 'sent',
      nextAttemptAt: null,
      leaseUntil: null,
      lastError: null,
      providerMessageId: 'pm-1',
      createdAt: t,
      sentAt: t + 1,
      updatedAt: t + 1,
    })
    .execute()
  await db
    .insertInto('auditLogs')
    .values({
      id: 'rt-al',
      actorId: 'rt-u0',
      action: 'ticket.update',
      targetType: 'ticket',
      targetId: 'rt-t-open',
      dataJson: '{"note":"it\'s ;\\n done"}',
      createdAt: t + 2,
    })
    .execute()

  await db
    .insertInto('categories')
    .values({
      id: 'rt-cat',
      nameZh: '账单 💳',
      nameEn: "Billing & 'refunds'",
      descriptionZh: '充值、退款；\n发票',
      descriptionEn: null,
      sort: 7,
      active: 0,
      createdAt: t,
      updatedAt: t + 1,
      defaultAssigneeId: 'rt-u0',
    })
    .execute()
  await db
    .insertInto('attachments')
    .values({
      id: 'rt-a',
      uploaderId: 'rt-u1',
      ticketId: 'rt-t-open',
      messageId: 'rt-m-odd',
      storageKey: 'att/2023/11/00000000-0000-7000-8000-00000000000b',
      mime: 'application/pdf',
      size: 123_456,
      width: null,
      height: null,
      filename: "报告 📎 it's; final.pdf",
      createdAt: t,
      linkedAt: t + 1,
    })
    .execute()
  await db
    .insertInto('notificationPrefs')
    .values({
      userId: 'rt-u0',
      prefsJson: JSON.stringify({
        email: { reply: true, status: false, assigned: true },
        digest: 'daily',
        note: '通知 🔔 "quiet"',
      }),
      updatedAt: t,
    })
    .execute()
  await db
    .insertInto('notificationEvents')
    .values({
      id: 'rt-ne',
      ticketId: 'rt-t-open',
      recipientId: 'rt-u1',
      kind: 'reply',
      actorId: 'rt-u0',
      messageId: 'rt-m-odd',
      payloadJson: JSON.stringify({ subject: '工单 🎫', excerpt: ODD_TEXT, n: 3 }),
      createdAt: t + 3,
      outboxId: 'rt-eo-big',
    })
    .execute()
  await db
    .insertInto('emailTemplates')
    .values({
      kind: 'reply',
      locale: 'zh',
      subject: '回复：{{subject}} 🎫',
      body: '{{name}}，你好：\n\n> {{excerpt}}\n\n"客服" it\'s; done',
      updatedAt: t,
    })
    .execute()

  const email = {
    enabled: true,
    provider: 'smtp',
    fromName: '客服',
    fromAddress: 'help@x.com',
    replyTo: '',
    smtp: {
      host: 'smtp.x.com',
      port: 587,
      secure: 'starttls',
      username: 'u',
      passwordSealed: await sealSecret(secret, 'smtp-password'),
    },
    resendApiKeySealed: null,
  }
  await db
    .insertInto('settings')
    .values([
      { key: 'email', valueJson: JSON.stringify(email), updatedAt: t },
      {
        key: 'links',
        valueJson: JSON.stringify({
          generation: SEED_LINK_GENERATION,
          nonce: '00000000-0000-4000-8000-000000000001',
        }),
        updatedAt: t,
      },
    ])
    .execute()
}
