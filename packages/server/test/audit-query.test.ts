import { afterAll, describe, expect, test } from 'vitest'
import { auditQuery } from '../src/domain/audit'
import { CSV_MAX_ROWS, CSV_TRUNCATED_NOTICE } from '../src/domain/csv'
import { closeAll, createTestContext, dialectsUnderTest, loginAs } from './helpers'

afterAll(closeAll)

// biome-ignore lint/suspicious/noExplicitAny: loosely-typed JSON
const j = async (r: Response): Promise<any> => r.json()

const T0 = 1_750_000_000_000
const MIN = 60_000

/** Minimal RFC 4180 reader for the tests (quoted cells may hold commas, quotes, line breaks). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i++
    } else cell += ch
  }
  if (cell !== '' || row.length > 0) throw new Error('CSV must end with CRLF')
  return rows
}

describe.each(dialectsUnderTest())('audit log list and CSV (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const admin = await loginAs(c, { id: 1, email: 'boss@x.com', role: 'admin' })
    const agent = await loginAs(c, { id: 2, email: 'agent@x.com', role: 'agent' })
    const add = async (
      at: number,
      e: { actorId: string | null; action: string; targetType: string; targetId: string },
      data?: unknown,
    ) => {
      await c.db.executeQuery(auditQuery(c.db, { ...e, action: e.action as 'team.add', data }, at))
    }
    const get = (s: { session: string }, path: string) =>
      c.app.request(path, { headers: { authorization: `Bearer ${s.session}` } })
    return { ...c, admin, agent, add, get }
  }

  async function seed(c: Awaited<ReturnType<typeof setup>>) {
    const A = c.admin.userId
    const G = c.agent.userId
    await c.add(T0, { actorId: A, action: 'team.add', targetType: 'team', targetId: 'm1' })
    await c.add(
      T0 + MIN,
      { actorId: A, action: 'settings.update', targetType: 'settings', targetId: 'general' },
      { key: 'general' },
    )
    await c.add(
      T0 + 2 * MIN,
      { actorId: G, action: 'ticket.tags', targetType: 'ticket', targetId: 't1' },
      { added: ['=cmd|x', 'vip'], removed: [] },
    )
    await c.add(T0 + 3 * MIN, {
      actorId: null,
      action: 'team.unassign_on_leave',
      targetType: 'team',
      targetId: 'm2',
    })
    await c.add(
      T0 + 4 * MIN,
      { actorId: A, action: 'settings.update', targetType: 'settings', targetId: 'sla' },
      { key: 'sla' },
    )
  }

  test('lists newest first with actor names and parsed data; admin only', async () => {
    const c = await setup()
    await seed(c)
    const r = await c.get(c.admin, '/api/admin/audit')
    expect(r.status).toBe(200)
    const body = await j(r)
    expect(body.total).toBe(5)
    expect(body.page).toBe(1)
    expect(body.pageSize).toBe(20)
    expect(body.items.map((i: { createdAt: number }) => i.createdAt)).toEqual([
      T0 + 4 * MIN,
      T0 + 3 * MIN,
      T0 + 2 * MIN,
      T0 + MIN,
      T0,
    ])
    expect(body.items[0]).toEqual({
      id: expect.any(String),
      actor: { id: c.admin.userId, name: 'boss' },
      action: 'settings.update',
      targetType: 'settings',
      targetId: 'sla',
      data: { key: 'sla' },
      createdAt: T0 + 4 * MIN,
    })
    expect(body.items[1].actor).toBeNull()
    expect(body.items[1].data).toBeNull()
    expect(body.items[2].actor).toEqual({ id: c.agent.userId, name: 'agent' })

    expect((await c.get(c.agent, '/api/admin/audit')).status).toBe(403)
    expect((await c.get(c.agent, '/api/admin/audit.csv')).status).toBe(403)
  })

  test('filters by action, actor, target type and time (inclusive); pages', async () => {
    const c = await setup()
    await seed(c)
    const ids = async (q: string) => {
      const r = await c.get(c.admin, `/api/admin/audit?${q}`)
      expect(r.status).toBe(200)
      const b = await j(r)
      return {
        total: b.total,
        at: b.items.map((i: { createdAt: number }) => (i.createdAt - T0) / MIN),
      }
    }
    expect(await ids('action=settings.update')).toEqual({ total: 2, at: [4, 1] })
    expect(await ids(`actorId=${c.agent.userId}`)).toEqual({ total: 1, at: [2] })
    expect(await ids('targetType=team')).toEqual({ total: 2, at: [3, 0] })
    expect(await ids(`from=${T0 + MIN}&to=${T0 + 3 * MIN}`)).toEqual({ total: 3, at: [3, 2, 1] })
    expect(await ids(`action=settings.update&from=${T0 + 2 * MIN}`)).toEqual({ total: 1, at: [4] })
    expect(await ids('pageSize=2')).toEqual({ total: 5, at: [4, 3] })
    expect(await ids('pageSize=2&page=3')).toEqual({ total: 5, at: [0] })
    expect(await ids('pageSize=2&page=4')).toEqual({ total: 5, at: [] })
    for (const q of ['page=0', 'pageSize=0', 'pageSize=1000', 'from=x', 'to=-1']) {
      expect((await c.get(c.admin, `/api/admin/audit?${q}`)).status).toBe(400)
    }
  })

  test('CSV has the same rows as JSON (all pages), formula-safe, with a file name', async () => {
    const c = await setup()
    await seed(c)
    // Cells that would be formulas: an actor's username and a target id.
    await c.db
      .updateTable('users')
      .set({ username: '@SUM(1)' })
      .where('id', '=', c.agent.userId)
      .execute()
    await c.add(T0 + 5 * MIN, {
      actorId: c.agent.userId,
      action: 'ticket.tags',
      targetType: 'ticket',
      targetId: '=HYPERLINK("http://e.vil","x")',
    })
    const q = 'from=0&pageSize=1&page=2' // paging does not apply to the export
    const json = await j(await c.get(c.admin, '/api/admin/audit?pageSize=50'))
    const r = await c.get(c.admin, `/api/admin/audit.csv?${q}`)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(r.headers.get('content-disposition')).toBe('attachment; filename="audit.csv"')
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      await r.arrayBuffer(),
    )
    expect(text.startsWith('﻿')).toBe(true)
    const rows = parseCsv(text.slice(1))
    expect(rows[0]).toEqual([
      'createdAt',
      'actorId',
      'actorName',
      'action',
      'targetType',
      'targetId',
      'data',
    ])
    const formulaSafe = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v)
    expect(rows.slice(1)).toEqual(
      json.items.map(
        (i: {
          createdAt: number
          actor: { id: string; name: string } | null
          action: string
          targetType: string
          targetId: string
          data: unknown
        }) =>
          [
            new Date(i.createdAt).toISOString(),
            i.actor?.id ?? '',
            i.actor?.name ?? '',
            i.action,
            i.targetType,
            i.targetId,
            i.data === null ? '' : JSON.stringify(i.data),
          ].map(formulaSafe),
      ),
    )
    // End to end: the newest row's actor name and target id are prefixed, then quoted.
    expect(json.items[0].targetId).toBe('=HYPERLINK("http://e.vil","x")')
    expect(rows[1]?.[2]).toBe("'@SUM(1)")
    expect(rows[1]?.[5]).toBe(`'=HYPERLINK("http://e.vil","x")`)
    expect(text).toContain(
      `,'@SUM(1),ticket.tags,ticket,"'=HYPERLINK(""http://e.vil"",""x"")",\r\n`,
    )
    // Filters apply to the export too.
    const filtered = parseCsv(
      (await (await c.get(c.admin, '/api/admin/audit.csv?targetType=team')).text()).replace(
        /^﻿/,
        '',
      ),
    )
    expect(filtered.slice(1).map((row) => row[5])).toEqual(['m2', 'm1'])
  })

  test('more than 10,000 rows: 10,000 rows then a truncation notice as the last row', async () => {
    const c = await setup()
    const total = CSV_MAX_ROWS + 1
    const rows = Array.from({ length: total }, (_, i) => ({
      id: `a${String(i).padStart(6, '0')}`,
      actorId: null,
      action: 'team.add',
      targetType: 'team',
      targetId: `m${i}`,
      dataJson: null,
      createdAt: T0 + i,
    }))
    for (let i = 0; i < rows.length; i += 500) {
      await c.db
        .insertInto('auditLogs')
        .values(rows.slice(i, i + 500))
        .execute()
    }
    const r = await c.get(c.admin, '/api/admin/audit.csv')
    expect(r.status).toBe(200)
    const parsed = parseCsv((await r.text()).replace(/^﻿/, ''))
    expect(parsed).toHaveLength(1 + CSV_MAX_ROWS + 1)
    expect(parsed[1]?.[5]).toBe(`m${total - 1}`) // newest first
    expect(parsed[CSV_MAX_ROWS]?.[5]).toBe('m1')
    expect(parsed.at(-1)).toEqual([CSV_TRUNCATED_NOTICE])
  })
})
