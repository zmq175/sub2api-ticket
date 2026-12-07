// Workers-safe test fixture (Kysely only): used by Node tests and test/worker.
import { sql } from 'kysely'
import { canonicalDump } from '../../src/backup/canonical'
import type { Db, Dialect } from '../../src/db/schema'

/** Tables deliberately left out of backups (plus `sqlite_sequence` and D1's internal `_cf_%`). */
export const NOT_EXPORTED = ['rate_limits', 'ticket_presence', 'backups', 'd1_migrations']

/** Every user table of the live database with its column names (sorted). */
export async function liveSchema(db: Db, dialect: Dialect): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  if (dialect === 'postgres') {
    // Single-word aliases: CamelCasePlugin rewrites result keys.
    const cols = await sql<{ tbl: string; col: string }>`
      select c.table_name as tbl, c.column_name as col from information_schema.columns c
      join information_schema.tables t
        on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = current_schema() and t.table_type = 'BASE TABLE'`.execute(db)
    for (const r of cols.rows) out.set(r.tbl, [...(out.get(r.tbl) ?? []), r.col])
  } else {
    const tables = await sql<{ name: string }>`
      select name from sqlite_master where type = 'table'`.execute(db)
    for (const { name } of tables.rows) {
      const cols = await sql<{ name: string }>`select name from pragma_table_info(${name})`.execute(
        db,
      )
      out.set(
        name,
        cols.rows.map((c) => c.name),
      )
    }
  }
  for (const [k, v] of out) out.set(k, v.sort())
  return out
}

/**
 * At least one row in every exported table (counters and categories already hold migration seed
 * rows), so a `SELECT *` of each table shows its full column set.
 */
export async function seedOneRowPerTable(db: Db, t = 1_700_000_000_000): Promise<void> {
  // Migration 0002 stamps the default category with the migration time (whole seconds on SQLite,
  // milliseconds on PG): pin it so databases seeded at different moments hold identical data.
  await db.updateTable('categories').set({ createdAt: t, updatedAt: t }).execute()
  const category = await db.selectFrom('categories').select('id').executeTakeFirstOrThrow()
  await db
    .insertInto('settings')
    .values({ key: 'seed', valueJson: '{"a":1}', updatedAt: t })
    .execute()
  await db
    .insertInto('users')
    .values({
      id: 'seed-u',
      sub2apiUserId: 4242,
      email: 'seed@x.com',
      username: 'seed',
      sub2apiRole: 'user',
      status: 'active',
      locale: null,
      createdAt: t,
      updatedAt: t,
    })
    .execute()
  await db
    .insertInto('teamMembers')
    .values({
      id: 'seed-tm',
      userId: 'seed-u',
      sub2apiUserId: 4242,
      emailLower: 'seed@x.com',
      role: 'agent',
      createdBy: null,
      createdAt: t,
      lastAssignedAt: null,
    })
    .execute()
  await db
    .insertInto('tags')
    .values({ id: 'seed-tag', name: 'Seed', nameLower: 'seed', createdAt: t })
    .execute()
  await db
    .insertInto('cannedReplies')
    .values({
      id: 'seed-cr',
      ownerId: 'seed-u',
      title: 't',
      body: 'b',
      createdBy: 'seed-u',
      createdAt: t,
      updatedAt: t,
    })
    .execute()
  await db
    .insertInto('emailTemplates')
    .values({ kind: 'reply', locale: 'en', subject: 's', body: 'b', updatedAt: t })
    .execute()
  await db
    .insertInto('notificationPrefs')
    .values({ userId: 'seed-u', prefsJson: '{}', updatedAt: t })
    .execute()
  await db
    .insertInto('tickets')
    .values({
      id: 'seed-t',
      number: 1,
      requesterId: 'seed-u',
      subject: 's',
      categoryId: category.id,
      priority: 'normal',
      status: 'open',
      assigneeId: null,
      contextJson: null,
      createdAt: t,
      updatedAt: t,
      lastActivityAt: t,
      firstResponseAt: null,
      resolvedAt: null,
      closedAt: null,
      lastUserReplyAt: null,
      lastAgentReplyAt: null,
    })
    .execute()
  await db
    .insertInto('messages')
    .values({
      id: 'seed-m',
      ticketId: 'seed-t',
      authorId: 'seed-u',
      kind: 'reply',
      body: 'hello',
      eventJson: null,
      createdAt: t,
    })
    .execute()
  await db
    .insertInto('attachments')
    .values({
      id: 'seed-a',
      uploaderId: 'seed-u',
      ticketId: 'seed-t',
      messageId: 'seed-m',
      storageKey: 'att/2023/11/00000000-0000-7000-8000-00000000000a',
      mime: 'image/png',
      size: 10,
      width: 1,
      height: 1,
      filename: null,
      createdAt: t,
      linkedAt: t,
    })
    .execute()
  await db.insertInto('ticketTags').values({ ticketId: 'seed-t', tagId: 'seed-tag' }).execute()
  await db
    .insertInto('notificationEvents')
    .values({
      id: 'seed-ne',
      ticketId: 'seed-t',
      recipientId: 'seed-u',
      kind: 'reply',
      actorId: null,
      messageId: 'seed-m',
      payloadJson: null,
      createdAt: t,
      outboxId: null,
    })
    .execute()
  await db
    .insertInto('emailOutbox')
    .values({
      id: 'seed-eo',
      kind: 'reply',
      ticketId: 'seed-t',
      recipientId: 'seed-u',
      toEmail: 'seed@x.com',
      locale: 'en',
      subject: 's',
      textBody: 't',
      htmlBody: 'h',
      headersJson: '{}',
      status: 'pending',
      nextAttemptAt: null,
      leaseUntil: null,
      lastError: null,
      providerMessageId: null,
      createdAt: t,
      sentAt: null,
      updatedAt: t,
    })
    .execute()
  await db
    .insertInto('auditLogs')
    .values({
      id: 'seed-al',
      actorId: null,
      action: 'settings.update',
      targetType: 'settings',
      targetId: 'seed',
      dataJson: null,
      createdAt: t,
    })
    .execute()
}

/**
 * `canonicalDump` without the `links` settings row: every restore rewrites it (ruling T6-3), so
 * restored data equals its source everywhere else.
 */
export async function dumpWithoutLinks(db: Db): Promise<Record<string, string[]>> {
  const d = await canonicalDump(db)
  d.settings = (d.settings ?? []).filter((l) => !l.startsWith('{"key":"links",'))
  return d
}

/** The `links` generation stored in `db` (null when there is no row). */
export async function linkGeneration(db: Db): Promise<number | null> {
  const row = await db
    .selectFrom('settings')
    .select('valueJson')
    .where('key', '=', 'links')
    .executeTakeFirst()
  return row ? (JSON.parse(row.valueJson) as { generation: number }).generation : null
}
