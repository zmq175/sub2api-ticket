import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { afterAll, describe, expect, test } from 'vitest'
import { migrateNode } from '../src/db/migrate'
import { closeAll, dialectsUnderTest, freshDb, migrationsDir } from './helpers'

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  await closeAll()
})

/** A directory holding only the migrations whose file name sorts before `before`. */
function migrationsBefore(dialect: 'sqlite' | 'postgres', before: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'tickets-mig-'))
  dirs.push(dir)
  for (const f of readdirSync(migrationsDir(dialect))) {
    if (f.endsWith('.sql') && f < before)
      copyFileSync(join(migrationsDir(dialect), f), join(dir, f))
  }
  return dir
}

describe.each(dialectsUnderTest())('migration 0005 (%s)', (d) => {
  test('migration 0005 applies on top of 0004 and backfills status_changed_at', async () => {
    // Ruling T13-1: the auto-resolve/close clock of waiting_user and resolved tickets starts at the
    // upgrade, so the first cron run after it does not mass-resolve (and mail) or close old tickets.
    const dialect = d as 'sqlite' | 'postgres'
    const db = await freshDb(d, { migrate: false })
    expect(await migrateNode(db, dialect, migrationsBefore(dialect, '0005'))).toEqual([
      '0001_init.sql',
      '0002_default_category.sql',
      '0003_attachments.sql',
      '0004_email.sql',
    ])
    await db
      .insertInto('users')
      .values({
        id: 'u1',
        sub2apiUserId: 1,
        email: 'u@x.com',
        username: 'u',
        sub2apiRole: 'user',
        status: 'active',
        createdAt: 1,
        updatedAt: 1,
      })
      .execute()
    const category = await db.selectFrom('categories').select('id').executeTakeFirstOrThrow()
    const ticket = (
      number: number,
      status: string,
      t: { updatedAt: number; resolvedAt: number | null; closedAt: number | null },
    ) => ({
      id: `t${number}`,
      number,
      requesterId: 'u1',
      subject: 's',
      categoryId: category.id,
      priority: 'normal',
      status,
      assigneeId: null,
      contextJson: null,
      createdAt: 10,
      updatedAt: t.updatedAt,
      lastActivityAt: t.updatedAt,
      firstResponseAt: null,
      resolvedAt: t.resolvedAt,
      closedAt: t.closedAt,
      lastUserReplyAt: null,
      lastAgentReplyAt: null,
    })
    await db
      .insertInto('tickets')
      .values([
        // A reopened ticket can still carry an old resolved_at: open uses updated_at.
        ticket(1, 'open', { updatedAt: 100, resolvedAt: 50, closedAt: null }),
        // Auto-close candidates: the clock starts at the migration, not at resolved_at.
        ticket(2, 'resolved', { updatedAt: 250, resolvedAt: 200, closedAt: null }),
        // Resolved first, then closed: closed uses closed_at.
        ticket(3, 'closed', { updatedAt: 450, resolvedAt: 300, closedAt: 400 }),
        // Auto-resolve candidates: the clock starts at the migration, not at updated_at.
        ticket(4, 'waiting_user', { updatedAt: 500, resolvedAt: null, closedAt: null }),
      ])
      .execute()

    // SQLite's clock has whole-second precision.
    const before = Math.floor(Date.now() / 1000) * 1000
    expect(await migrateNode(db, dialect, migrationsDir(dialect))).toEqual(['0005_workspace.sql'])
    const after = Date.now()

    const rows = await db
      .selectFrom('tickets')
      .select([
        'number',
        'statusChangedAt',
        'slaPausedMinutes',
        'firstResponseDueAt',
        'resolveDueAt',
        'rating',
      ])
      .orderBy('number')
      .execute()
    const migratedAt = expect.toSatisfy(
      (v: unknown) => typeof v === 'number' && v >= before && v <= after,
      'the migration time',
    )
    expect(rows.map((r) => ({ ...r, slaPausedMinutes: Number(r.slaPausedMinutes) }))).toEqual([
      {
        number: 1,
        statusChangedAt: 100,
        slaPausedMinutes: 0,
        firstResponseDueAt: null,
        resolveDueAt: null,
        rating: null,
      },
      {
        number: 2,
        statusChangedAt: migratedAt,
        slaPausedMinutes: 0,
        firstResponseDueAt: null,
        resolveDueAt: null,
        rating: null,
      },
      {
        number: 3,
        statusChangedAt: 400,
        slaPausedMinutes: 0,
        firstResponseDueAt: null,
        resolveDueAt: null,
        rating: null,
      },
      {
        number: 4,
        statusChangedAt: migratedAt,
        slaPausedMinutes: 0,
        firstResponseDueAt: null,
        resolveDueAt: null,
        rating: null,
      },
    ])

    // New tables and columns exist and accept rows.
    await db
      .insertInto('tags')
      .values({ id: 'g1', name: 'VIP', nameLower: 'vip', createdAt: 1 })
      .execute()
    await expect(
      db
        .insertInto('tags')
        .values({ id: 'g2', name: 'vip', nameLower: 'vip', createdAt: 1 })
        .execute(),
    ).rejects.toThrow()
    await db.insertInto('ticketTags').values({ ticketId: 't1', tagId: 'g1' }).execute()
    await db
      .insertInto('cannedReplies')
      .values({
        id: 'c1',
        ownerId: null,
        title: 't',
        body: 'b',
        createdBy: 'u1',
        createdAt: 1,
        updatedAt: 1,
      })
      .execute()
    await db
      .insertInto('ticketPresence')
      .values({ ticketId: 't1', userId: 'u1', mode: 'viewing', updatedAt: 1 })
      .execute()
    await db.updateTable('categories').set({ defaultAssigneeId: 'u1' }).execute()
    await db.updateTable('teamMembers').set({ lastAssignedAt: 5 }).execute()
    for (const t of ['tags', 'ticket_tags', 'canned_replies', 'ticket_presence']) {
      const r = await sql<{ n: number }>`select count(*) as n from ${sql.table(t)}`.execute(db)
      expect(Number(r.rows[0]?.n)).toBe(1)
    }
  })
})
