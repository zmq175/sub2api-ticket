import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from 'kysely'
import { afterAll, describe, expect, test } from 'vitest'
import { atomic } from '../src/db/atomic'
import { migrateNode } from '../src/db/migrate'
import { closeAll, dialectsUnderTest, freshDb, migrationsDir } from './helpers'

afterAll(closeAll)

describe.each(dialectsUnderTest())('db (%s)', (d) => {
  if (d === 'd1') return
  test('migrations apply once', async () => {
    const db = await freshDb(d)
    expect(await migrateNode(db, d, migrationsDir(d))).toEqual([])
  })

  test('first migration seeds ticket counter', async () => {
    const db = await freshDb(d)
    const r = await db.selectFrom('counters').selectAll().execute()
    expect(r).toEqual([{ name: 'ticket_number', value: 0 }])
  })

  test('default category migration seeds once and only into an empty table', async () => {
    const db = await freshDb(d)
    const rows = await db.selectFrom('categories').selectAll().execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: '00000000-0000-7000-8000-000000000001', active: 1 })
    expect(Number(rows[0]?.createdAt)).toBeGreaterThan(1_600_000_000_000)
    const text = readFileSync(join(migrationsDir(d), '0002_default_category.sql'), 'utf8')
    const stmt = text
      .split('\n')
      .filter((l) => !l.startsWith('--'))
      .join('\n')
      .replace(/;\s*$/, '')
    await sql.raw(stmt).execute(db)
    expect(await db.selectFrom('categories').selectAll().execute()).toHaveLength(1)
  })

  test('atomic commits all queries', async () => {
    const db = await freshDb(d)
    const a = db.insertInto('counters').values({ name: 'a', value: 1 }).compile()
    const b = db.insertInto('counters').values({ name: 'b', value: 2 }).compile()
    await atomic(db, d, [a, b])
    const r = await db.selectFrom('counters').where('name', 'in', ['a', 'b']).selectAll().execute()
    expect(r).toHaveLength(2)
  })

  test('atomic returns the rows each statement changed', async () => {
    const db = await freshDb(d)
    const a = db.insertInto('counters').values({ name: 'r', value: 1 }).compile()
    const miss = db.updateTable('counters').set({ value: 2 }).where('name', '=', 'none').compile()
    const hit = db.updateTable('counters').set({ value: 3 }).where('name', '=', 'r').compile()
    expect(await atomic(db, d, [a, miss, hit])).toEqual([1, 0, 1])
  })

  test('atomic rolls back on failure', async () => {
    const db = await freshDb(d)
    const ok = db.insertInto('counters').values({ name: 'x', value: 1 }).compile()
    const dup = db.insertInto('counters').values({ name: 'x', value: 2 }).compile()
    await expect(atomic(db, d, [ok, dup])).rejects.toThrow()
    expect(await db.selectFrom('counters').where('name', '=', 'x').selectAll().execute()).toEqual(
      [],
    )
  })

  test('bigint columns come back as numbers', async () => {
    const db = await freshDb(d)
    await db
      .insertInto('rateLimits')
      .values({ key: 'k', windowStart: 1_700_000_000_000, count: 1 })
      .execute()
    const r = await db.selectFrom('rateLimits').selectAll().executeTakeFirstOrThrow()
    expect(typeof r.windowStart).toBe('number')
    expect(r.windowStart).toBe(1_700_000_000_000)
  })

  test('team_members partial unique indexes', async () => {
    const db = await freshDb(d)
    const base = { userId: null, sub2apiUserId: null, role: 'agent', active: 1, createdBy: null }
    const row = (id: string, emailLower: string | null) => ({
      ...base,
      id,
      emailLower,
      createdAt: 1,
    })
    await db.insertInto('teamMembers').values(row('1', 'a@x.com')).execute()
    await expect(
      db.insertInto('teamMembers').values(row('2', 'a@x.com')).execute(),
    ).rejects.toThrow()
    // NULL emails never collide
    await db.insertInto('teamMembers').values(row('3', null)).execute()
    await db.insertInto('teamMembers').values(row('4', null)).execute()
  })

  test('foreign keys are enforced', async () => {
    const db = await freshDb(d)
    await expect(
      db
        .insertInto('messages')
        .values({
          id: 'm',
          ticketId: 'nope',
          authorId: null,
          kind: 'reply',
          body: 'x',
          eventJson: null,
          createdAt: 1,
        })
        .execute(),
    ).rejects.toThrow()
  })
})
