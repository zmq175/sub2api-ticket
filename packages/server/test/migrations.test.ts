import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { afterAll, describe, expect, test } from 'vitest'
import { migrateNode } from '../src/db/migrate'
import { liveSchema, seedOneRowPerTable } from './fixtures/backup-seed'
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
    expect(await migrateNode(db, dialect, migrationsBefore(dialect, '0006'))).toEqual([
      '0005_workspace.sql',
    ])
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

describe.each(dialectsUnderTest())('migration 0006 (%s)', (d) => {
  test('migration 0006 applies on top of 0005', async () => {
    const dialect = d as 'sqlite' | 'postgres'
    const db = await freshDb(d, { migrate: false })
    await migrateNode(db, dialect, migrationsBefore(dialect, '0006'))
    await seedOneRowPerTable(db)
    expect(await migrateNode(db, dialect, migrationsDir(dialect))).toEqual(['0006_backup.sql'])

    // Existing attachments are not purged.
    const att = await db.selectFrom('attachments').select(['id', 'purgedAt']).execute()
    expect(att).toEqual([{ id: 'seed-a', purgedAt: null }])
    const live = await liveSchema(db, d)
    expect(live.get('attachments')).toContain('purged_at')
    expect(live.get('backups')).toEqual(
      [
        'id',
        'status',
        'trigger',
        'scheduled_for',
        'include_attachments',
        'created_by',
        'created_at',
        'started_at',
        'finished_at',
        'as_of',
        'app_version',
        'schema_version',
        'state_json',
        'segments',
        'size_bytes',
        'summary_json',
        'slice_rows',
        'kills',
        'clean_steps',
        'failures',
        'step_started_at',
        'lease_until',
        'error_code',
        'error',
        'deleted_segments',
        'updated_at',
      ].sort(),
    )

    const indexes =
      dialect === 'postgres'
        ? await sql<{ name: string }>`select indexname as name from pg_indexes
            where schemaname = current_schema()`.execute(db)
        : await sql<{ name: string }>`select name from sqlite_master where type = 'index'`.execute(
            db,
          )
    expect(indexes.rows.map((r) => r.name)).toEqual(
      expect.arrayContaining([
        'backups_schedule_uq',
        'backups_active_uq',
        'backups_status_created_idx',
        'rate_limits_window_idx',
        'notification_events_created_idx',
        'attachments_unpurged_created_idx',
      ]),
    )

    const job = (id: string, trigger: string, scheduledFor: string | null, status = 'done') => ({
      id,
      status,
      trigger,
      scheduledFor,
      createdBy: null,
      createdAt: 1,
      startedAt: null,
      finishedAt: null,
      asOf: null,
      appVersion: '0.0.0',
      schemaVersion: null,
      stateJson: '{}',
      summaryJson: null,
      sliceRows: 2000,
      stepStartedAt: null,
      leaseUntil: null,
      errorCode: null,
      error: null,
      updatedAt: 1,
    })
    await db
      .insertInto('backups')
      .values(job('b1', 'schedule', '2026-12-08', 'queued'))
      .execute()
    // One scheduled run per day...
    await expect(
      db
        .insertInto('backups')
        .values(job('b2', 'schedule', '2026-12-08'))
        .execute(),
    ).rejects.toThrow()
    await db
      .insertInto('backups')
      .values(job('b3', 'schedule', '2026-12-09'))
      .execute()
    // ...but manual runs are not limited by the index.
    await db
      .insertInto('backups')
      .values(job('b4', 'manual', null))
      .execute()
    await db
      .insertInto('backups')
      .values(job('b5', 'manual', null))
      .execute()
    await db
      .insertInto('backups')
      .values(job('b6', 'manual', '2026-12-08'))
      .execute()
    // One active (queued or running) job at a time; deleting and finished jobs do not count.
    for (const [id, status] of [
      ['b7', 'queued'],
      ['b8', 'running'],
    ] as const) {
      await expect(
        db
          .insertInto('backups')
          .values(job(id, 'manual', null, status))
          .execute(),
      ).rejects.toThrow()
    }
    await db
      .insertInto('backups')
      .values(job('b9', 'manual', null, 'deleting'))
      .execute()
    const rows = await db
      .selectFrom('backups')
      .select([
        'id',
        'includeAttachments',
        'segments',
        'sizeBytes',
        'kills',
        'cleanSteps',
        'failures',
        'deletedSegments',
      ])
      .orderBy('id')
      .execute()
    expect(rows.map((r) => r.id)).toEqual(['b1', 'b3', 'b4', 'b5', 'b6', 'b9'])
    expect(rows[0]).toEqual({
      id: 'b1',
      includeAttachments: 0,
      segments: 0,
      sizeBytes: 0,
      kills: 0,
      cleanSteps: 0,
      failures: 0,
      deletedSegments: 0,
    })
    // Sizes past 2^31 fit (PG BIGINT).
    await db
      .updateTable('backups')
      .set({ sizeBytes: 2 ** 40 })
      .where('id', '=', 'b1')
      .execute()
    const big = await db
      .selectFrom('backups')
      .select('sizeBytes')
      .where('id', '=', 'b1')
      .executeTakeFirst()
    expect(big?.sizeBytes).toBe(2 ** 40)
  })
})
