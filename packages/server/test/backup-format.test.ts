import { execFileSync, spawnSync } from 'node:child_process'
import { createHmac, hkdfSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { RESTORE_EXIT_CODES } from '@sub2api-ticket/shared'
import { afterAll, describe, expect, test } from 'vitest'
import { canonicalDump } from '../src/backup/canonical'
import { GunzipError, gunzip, gzip } from '../src/backup/gzip'
import { currentSchema, encodeRow, readTablePage } from '../src/backup/rows'
import { secretCheck } from '../src/backup/secret-check'
import { BACKUP_TABLES, type TableSpec } from '../src/backup/tables'
import { parseTar, TAR_EOF, tarEntry } from '../src/backup/tar'
import { envSchema, parseEnv } from '../src/env'
import { assertAttachmentKey, assertStorageKey, isAttachmentKey } from '../src/storage/types'
import { liveSchema, NOT_EXPORTED, seedOneRowPerTable } from './fixtures/backup-seed'
import { closeAll, dialectsUnderTest, freshDb } from './helpers'

afterAll(closeAll)

const spec = (name: string): TableSpec => {
  const s = BACKUP_TABLES.find((t) => t.name === name)
  if (!s) throw new Error(`no table ${name}`)
  return s
}

const enc = new TextEncoder()
const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.byteLength
  }
  return out
}

async function* chunked(data: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < data.byteLength; i += size) yield data.subarray(i, i + size)
}

async function readAll(it: AsyncIterable<{ name: string; data: Uint8Array }>) {
  const out: { name: string; data: Uint8Array }[] = []
  for await (const e of it) out.push(e)
  return out
}

describe('BACKUP_TABLES', () => {
  test('follows the format table: order, keys, asOf filter, page size', () => {
    expect(BACKUP_TABLES.map((t) => [t.name, t.pk.join(','), t.asOf, t.pageRows])).toEqual([
      ['counters', 'name', false, 500],
      ['settings', 'key', false, 20],
      ['users', 'id', false, 500],
      ['team_members', 'id', false, 500],
      ['categories', 'id', false, 500],
      ['tags', 'id', false, 500],
      ['canned_replies', 'id', false, 500],
      ['email_templates', 'kind,locale', false, 500],
      ['notification_prefs', 'user_id', false, 500],
      ['tickets', 'id', true, 500],
      ['messages', 'id', true, 200],
      ['attachments', 'id', true, 500],
      ['ticket_tags', 'ticket_id,tag_id', false, 500],
      ['notification_events', 'id', true, 500],
      ['email_outbox', 'id', true, 100],
      ['audit_logs', 'id', true, 500],
    ])
    const parents = Object.fromEntries(
      BACKUP_TABLES.map((t) => [
        t.name,
        t.parents.map((p) => `${p.column}->${p.table}:${p.onMissing}`).sort(),
      ]),
    )
    expect(parents).toEqual({
      counters: [],
      settings: [],
      users: [],
      team_members: ['user_id->users:null'],
      categories: ['default_assignee_id->users:null'],
      tags: [],
      canned_replies: ['created_by->users:drop', 'owner_id->users:drop'],
      email_templates: [],
      notification_prefs: ['user_id->users:drop'],
      tickets: [
        'assignee_id->users:null',
        'category_id->categories:drop',
        'requester_id->users:drop',
      ],
      messages: ['author_id->users:null', 'ticket_id->tickets:drop'],
      attachments: [
        'message_id->messages:drop',
        'ticket_id->tickets:null',
        'uploader_id->users:drop',
      ],
      ticket_tags: ['tag_id->tags:drop', 'ticket_id->tickets:drop'],
      notification_events: ['recipient_id->users:drop', 'ticket_id->tickets:drop'],
      email_outbox: [],
      audit_logs: [],
    })
    // A parent is always written before its children.
    const order = BACKUP_TABLES.map((t) => t.name)
    for (const t of BACKUP_TABLES) {
      for (const p of t.parents) expect(order.indexOf(p.table)).toBeLessThan(order.indexOf(t.name))
    }
  })
})

describe.each(dialectsUnderTest())('backup rows (%s)', (d) => {
  test('BACKUP_TABLES matches the live schema', async () => {
    const db = await freshDb(d)
    await seedOneRowPerTable(db)
    const live = await liveSchema(db, d)
    for (const t of BACKUP_TABLES) {
      const page = await readTablePage(db, t, { after: null, limit: 1, asOf: null })
      expect(page.rows, t.name).toHaveLength(1)
      const keys = Object.keys(page.rows[0] ?? {}).sort()
      expect(keys, t.name).toEqual(live.get(t.name))
      for (const c of [...t.pk, ...t.parents.map((p) => p.column)]) expect(keys).toContain(c)
    }
    // Every table except the excluded ones is exported: a new table must be added to BACKUP_TABLES.
    const exportable = [...live.keys()]
      .filter((n) => !NOT_EXPORTED.includes(n) && n !== 'sqlite_sequence' && !n.startsWith('_cf_'))
      .sort()
    expect(BACKUP_TABLES.map((t) => t.name).sort()).toEqual(exportable)
  })

  test('readTablePage returns snake_case keys, including sub2api_user_id', async () => {
    const db = await freshDb(d)
    await seedOneRowPerTable(db)
    const { rows } = await readTablePage(db, spec('users'), { after: null, limit: 10, asOf: null })
    expect(rows[0]).toMatchObject({
      id: 'seed-u',
      sub2api_user_id: 4242,
      created_at: 1_700_000_000_000,
    })
    expect(rows[0]).not.toHaveProperty('sub2apiUserId')
    const tm = await readTablePage(db, spec('team_members'), { after: null, limit: 10, asOf: null })
    expect(tm.rows[0]).toMatchObject({ sub2api_user_id: 4242, email_lower: 'seed@x.com' })
  })

  test('readTablePage pages by composite key', async () => {
    const db = await freshDb(d)
    await seedOneRowPerTable(db)
    const base = await db.selectFrom('tickets').selectAll().executeTakeFirstOrThrow()
    for (const n of [2, 3]) {
      await db
        .insertInto('tickets')
        .values({ ...base, id: `seed-t${n}`, number: n })
        .execute()
      await db
        .insertInto('tags')
        .values({ id: `seed-tag${n}`, name: `T${n}`, nameLower: `t${n}`, createdAt: 1 })
        .execute()
    }
    // seed-t/seed-tag exists; add 6 more pairs for 7 rows.
    const pairs = [
      ['seed-t', 'seed-tag2'],
      ['seed-t', 'seed-tag3'],
      ['seed-t2', 'seed-tag'],
      ['seed-t2', 'seed-tag3'],
      ['seed-t3', 'seed-tag'],
      ['seed-t3', 'seed-tag2'],
    ]
    await db
      .insertInto('ticketTags')
      .values(pairs.map(([ticketId, tagId]) => ({ ticketId: ticketId ?? '', tagId: tagId ?? '' })))
      .execute()

    const seen: string[] = []
    const sizes: number[] = []
    let after: unknown[] | null = null
    for (let i = 0; i < 5; i++) {
      const page = await readTablePage(db, spec('ticket_tags'), { after, limit: 3, asOf: null })
      sizes.push(page.rows.length)
      for (const r of page.rows) seen.push(`${r.ticket_id}|${r.tag_id}`)
      after = page.last
      if (after === null) break
      expect(after).toEqual([page.rows[2]?.ticket_id, page.rows[2]?.tag_id])
    }
    expect(sizes).toEqual([3, 3, 1])
    // Key order is tuple order (each value here is a prefix of the next, so every collation agrees).
    const expected = [['seed-t', 'seed-tag'], ...pairs]
      .sort(([a1 = '', b1 = ''], [a2 = '', b2 = '']) =>
        a1 === a2 ? (b1 < b2 ? -1 : 1) : a1 < a2 ? -1 : 1,
      )
      .map(([a, b]) => `${a}|${b}`)
    expect(seen).toEqual(expected)
    expect(new Set(seen).size).toBe(7)
  })

  test('readTablePage: asOf drops rows created after it, only on asOf tables', async () => {
    const db = await freshDb(d)
    for (const [id, createdAt] of [
      ['a1', 100],
      ['a2', 200],
      ['a3', 300],
    ] as const) {
      await db
        .insertInto('auditLogs')
        .values({
          id,
          actorId: null,
          action: 'x',
          targetType: 't',
          targetId: 't',
          dataJson: null,
          createdAt,
        })
        .execute()
    }
    const page = await readTablePage(db, spec('audit_logs'), { after: null, limit: 10, asOf: 200 })
    expect(page.rows.map((r) => r.id)).toEqual(['a1', 'a2'])
    expect(page.last).toBeNull()
    await db.insertInto('settings').values({ key: 'k', valueJson: '1', updatedAt: 999 }).execute()
    const settings = await readTablePage(db, spec('settings'), { after: null, limit: 10, asOf: 1 })
    expect(settings.rows.map((r) => r.key)).toEqual(['k'])
  })

  test('currentSchema reads the latest applied migration', async () => {
    const db = await freshDb(d)
    expect(await currentSchema(db)).toEqual({ version: 6, migration: '0006_backup.sql' })
  })

  test('canonicalDump: every table, rows encoded and sorted, equal for equal data', async () => {
    const a = await freshDb(d)
    const b = await freshDb(d)
    await seedOneRowPerTable(a)
    await seedOneRowPerTable(b)
    const dumpA = await canonicalDump(a)
    expect(Object.keys(dumpA)).toEqual(BACKUP_TABLES.map((t) => t.name))
    expect(dumpA.users).toEqual([
      encodeRow(
        (await readTablePage(a, spec('users'), { after: null, limit: 10, asOf: null })).rows[0] ??
          {},
      ),
    ])
    expect(await canonicalDump(b)).toEqual(dumpA)
    await b.updateTable('users').set({ username: 'changed' }).execute()
    expect(await canonicalDump(b)).not.toEqual(dumpA)
  })
})

describe('encodeRow', () => {
  test('encodeRow sorts keys and rejects non-integer numbers, booleans, objects', () => {
    expect(encodeRow({ b: 1, a: 'x', c: null, _z: -5 })).toBe('{"_z":-5,"a":"x","b":1,"c":null}')
    expect(encodeRow({ s: 'quote " \\ \n 中文 😀' })).toBe(
      JSON.stringify({ s: 'quote " \\ \n 中文 😀' }),
    )
    for (const bad of [
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 60,
      true,
      false,
      {},
      [],
      1n,
      undefined,
    ]) {
      expect(() => encodeRow({ v: bad }), String(bad)).toThrow(/v/)
    }
  })
})

describe('tar', () => {
  const entries = [
    { name: 'empty.txt', data: new Uint8Array(0) },
    { name: 'tables/users/00001.jsonl', data: enc.encode('x'.repeat(512)) },
    {
      name: 'attachments/att/2026/12/00000000-0000-7000-8000-000000000001',
      data: Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 31 + 7) & 0xff),
    },
  ]
  const archive = concat([...entries.map((e) => tarEntry(e.name, e.data, 1_765_000_000)), TAR_EOF])

  test.each([1, 511, 64 * 1024])('tar round trip in %i-byte chunks', async (size) => {
    const back = await readAll(parseTar(chunked(archive, size)))
    expect(back.map((e) => e.name)).toEqual(entries.map((e) => e.name))
    back.forEach((e, i) => {
      expect(e.data.byteLength).toBe(entries[i]?.data.byteLength)
      expect(Buffer.from(e.data).equals(Buffer.from(entries[i]?.data ?? []))).toBe(true)
    })
  })

  test('ustar header: mode, owner, size, mtime, checksum, magic; data padded to 512', () => {
    const e = tarEntry('a.json', enc.encode('{}'), 8)
    expect(e.byteLength).toBe(1024)
    const field = (at: number, len: number) =>
      Buffer.from(e.subarray(at, at + len)).toString('latin1')
    expect(field(0, 7)).toBe('a.json\0')
    expect(field(100, 8)).toBe('0000644\0')
    expect(field(108, 8)).toBe('0000000\0')
    expect(field(116, 8)).toBe('0000000\0')
    expect(field(124, 12)).toBe('00000000002\0')
    expect(field(136, 12)).toBe('00000000010\0')
    expect(field(156, 1)).toBe('0')
    expect(field(257, 8)).toBe('ustar\x0000')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : (e[i] ?? 0)
    expect(Number.parseInt(field(148, 6), 8)).toBe(sum)
    expect(TAR_EOF).toEqual(new Uint8Array(1024))
  })

  test('names over 100 bytes throw', () => {
    expect(() => tarEntry('x'.repeat(100), new Uint8Array(0), 0)).not.toThrow()
    expect(() => tarEntry('x'.repeat(101), new Uint8Array(0), 0)).toThrow(/100/)
    // 34 three-byte characters = 102 bytes.
    expect(() => tarEntry('中'.repeat(34), new Uint8Array(0), 0)).toThrow(/100/)
  })

  test('an entry over maxEntryBytes throws before its data is read', async () => {
    const big = concat([tarEntry('big', new Uint8Array(2048), 1), TAR_EOF])
    // Only the header is available: the size check must not wait for the data.
    await expect(
      readAll(parseTar(chunked(big.subarray(0, 512), 512), { maxEntryBytes: 1024 })),
    ).rejects.toThrow(/too large/)
    expect(await readAll(parseTar(chunked(big, 512), { maxEntryBytes: 2048 }))).toHaveLength(1)
  })

  test('a bad header checksum throws', async () => {
    const bad = archive.slice()
    bad[0] = (bad[0] ?? 0) ^ 1
    await expect(readAll(parseTar(chunked(bad, 4096)))).rejects.toThrow(/checksum/)
  })

  test('a stream cut short throws', async () => {
    await expect(readAll(parseTar(chunked(archive.subarray(0, 2000), 512)))).rejects.toThrow(
      /truncated/,
    )
    // Complete entries but no end-of-archive blocks.
    await expect(
      readAll(parseTar(chunked(archive.subarray(0, archive.length - 1024), 512))),
    ).rejects.toThrow(/truncated/)
  })
})

describe('gzip', () => {
  test('concatenated gzip members read back as one tar.gz', async () => {
    const a = tarEntry('a.txt', enc.encode('hello'), 1)
    const b = tarEntry('b.txt', enc.encode('world'), 1)
    const segments = [await gzip(a), await gzip(b), await gzip(TAR_EOF)]
    for (const s of segments) expect([s[0], s[1]]).toEqual([0x1f, 0x8b])
    const file = concat(segments)
    // Node zlib (and `tar xzf`) read every member: the whole tar.
    const whole = new Uint8Array(gunzipSync(file))
    expect(Buffer.from(whole).equals(Buffer.from(concat([a, b, TAR_EOF])))).toBe(true)
    const back = await readAll(parseTar(chunked(whole, 700)))
    expect(back.map((e) => new TextDecoder().decode(e.data))).toEqual(['hello', 'world'])
    // gunzip handles one member: each segment decodes to its own entries.
    expect(Buffer.from(await gunzip(segments[0] ?? new Uint8Array())).equals(Buffer.from(a))).toBe(
      true,
    )
    expect(Buffer.from(await gunzip(segments[1] ?? new Uint8Array())).equals(Buffer.from(b))).toBe(
      true,
    )
    // ...and refuses several members rather than guessing.
    // (Node builds disagree here: some decode every member, some throw their own error.)
    await expect(gunzip(file)).rejects.toThrow(GunzipError)
    await expect(gunzip(file)).rejects.toThrow(/^gunzip: expected a single valid gzip member$/)
  })

  test('gunzip rejects corrupt data', async () => {
    const z = await gzip(enc.encode('x'.repeat(1000)))
    const bad = z.slice()
    bad[bad.length - 6] = (bad[bad.length - 6] ?? 0) ^ 0xff // CRC
    await expect(gunzip(bad)).rejects.toThrow(GunzipError)
    await expect(gunzip(z.subarray(0, z.length - 4))).rejects.toThrow(GunzipError)
    await expect(gunzip(enc.encode('not gzip at all, just text'))).rejects.toThrow(GunzipError)
    await expect(gunzip(new Uint8Array(0))).rejects.toThrow(GunzipError)
    expect(await gunzip(await gzip(new Uint8Array(0)))).toEqual(new Uint8Array(0))
  })
})

const hasTar = spawnSync('tar', ['--version']).status === 0

describe('system tar', () => {
  test.skipIf(!hasTar)('lists and extracts a multi-member archive byte for byte', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'backup-tar-'))
    try {
      const long = `tables/${'x'.repeat(93)}` // exactly 100 bytes
      const utf8 = 'attachments/中文-😀.bin'
      const big = Uint8Array.from({ length: 3 * 1024 * 1024 + 7 }, (_, i) => (i * 131 + 3) & 0xff)
      const files: [string, Uint8Array][] = [
        ['manifest.json', enc.encode('{"a":1}')],
        [long, enc.encode('long name\n')],
        [utf8, enc.encode('utf-8 name')],
        ['attachments/big.bin', big],
        ['empty', new Uint8Array(0)],
      ]
      expect(enc.encode(long).byteLength).toBe(100)
      const t = (i: number) =>
        tarEntry(files[i]?.[0] ?? '', files[i]?.[1] ?? new Uint8Array(), 1_765_000_000)
      // Segments as the writer makes them: manifest alone, entries, then the end blocks.
      const segments = [
        await gzip(t(0)),
        await gzip(concat([t(1), t(2)])),
        await gzip(t(3)),
        await gzip(concat([t(4), TAR_EOF])),
      ]
      const file = join(dir, 'backup.tar.gz')
      writeFileSync(file, concat(segments))

      const listed = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).trim().split('\n')
      expect(listed).toHaveLength(files.length)
      expect(listed).toEqual(
        expect.arrayContaining(['manifest.json', long, 'attachments/big.bin', 'empty']),
      )

      const out = join(dir, 'out')
      mkdirSync(out)
      execFileSync('tar', ['-xzf', file, '-C', out])
      for (const [name, data] of files) {
        expect(Buffer.from(readFileSync(join(out, name))).equals(Buffer.from(data)), name).toBe(
          true,
        )
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('secretCheck', () => {
  const id1 = '0190a5c0-0000-7000-8000-000000000001'
  const id2 = '0190a5c0-0000-7000-8000-000000000002'
  const s1 = 'a'.repeat(32)
  const s2 = 'b'.repeat(32)

  test('secretCheck differs per secret and per backup id', async () => {
    const v = await secretCheck(s1, id1)
    expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await secretCheck(s1, id1)).toBe(v)
    expect(await secretCheck(s2, id1)).not.toBe(v)
    expect(await secretCheck(s1, id2)).not.toBe(v)
  })

  test('is base64url(HMAC-SHA256(HKDF(APP_SECRET, "backup-secret-check"), backupId))', async () => {
    const key = Buffer.from(hkdfSync('sha256', s1, new Uint8Array(32), 'backup-secret-check', 32))
    const expected = createHmac('sha256', key).update(id1).digest('base64url')
    expect(await secretCheck(s1, id1)).toBe(expected)
  })
})

describe('shared pieces', () => {
  test('storage key accepts backups/<uuid>/00000.part and rejects backups/../x, backups/<uuid>/0.part', () => {
    const id = '0190a5c0-0000-7000-8000-000000000001'
    expect(() => assertStorageKey(`backups/${id}/00000.part`)).not.toThrow()
    expect(() => assertStorageKey(`backups/${id}/12345.part`)).not.toThrow()
    for (const bad of [
      'backups/../x',
      `backups/${id}/0.part`,
      `backups/${id}/000000.part`,
      `backups/${id}/00000.part/x`,
      `backups/${id}/00000`,
      `backups/${id}`,
      `/backups/${id}/00000.part`,
    ]) {
      expect(() => assertStorageKey(bad), bad).toThrow()
    }
  })

  test('attachment keys are only att/<yyyy>/<mm>/<uuid>, never backup segments or the probe', () => {
    const uuid = '0190a5c0-0000-7000-8000-00000000000a'
    expect(isAttachmentKey(`att/2026/12/${uuid}`)).toBe(true)
    expect(() => assertAttachmentKey(`att/2026/12/${uuid}`)).not.toThrow()
    for (const bad of [
      `backups/${uuid}/00000.part`,
      'healthz/probe',
      `att/2026/12/${uuid.toUpperCase()}`,
      `att/2026/12/${uuid}/x`,
      `att/2026/12/${uuid.replaceAll('-', '')}`,
      `att/26/12/${uuid}`,
      `att/2026/12/../../backups/${uuid}`,
      `/att/2026/12/${uuid}`,
      '',
    ]) {
      expect(isAttachmentKey(bad), bad).toBe(false)
      expect(() => assertAttachmentKey(bad), bad).toThrow(/attachment/)
    }
  })

  test('envSchema is exported and parseEnv behaves as before', () => {
    expect(Object.keys(envSchema.shape)).toEqual(
      expect.arrayContaining([
        'APP_SECRET',
        'DB_DRIVER',
        'SQLITE_PATH',
        'DATABASE_URL',
        'STORAGE_DRIVER',
      ]),
    )
    expect(envSchema.shape.APP_SECRET.safeParse('short').success).toBe(false)
    expect(envSchema.shape.APP_SECRET.safeParse('x'.repeat(32)).success).toBe(true)
    expect(() => parseEnv({ APP_SECRET: 'short' })).toThrow(/APP_SECRET/)
  })

  test('RESTORE_EXIT_CODES matches the CLI contract table', () => {
    expect(RESTORE_EXIT_CODES).toEqual({
      OK: 0,
      USAGE: 1,
      TARGET_NOT_EMPTY: 2,
      BACKUP_INCOMPATIBLE: 3,
      BACKUP_CORRUPT: 3,
      SECRET_MISMATCH: 4,
      STORAGE_FAILED: 5,
    })
  })
})
