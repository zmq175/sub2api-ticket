import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TICKET_STATUSES } from '@sub2api-ticket/shared'
import {
  InsertQueryNode,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  sql,
} from 'kysely'
import { afterAll, describe, expect, test } from 'vitest'
import { canonicalDump } from '../src/backup/canonical'
import { splitSqlStatements } from '../src/backup/d1-sql'
import { tarEntry } from '../src/backup/tar'
import { backupToFile } from '../src/cli/backup'
import { UsageError } from '../src/cli/env'
import { RestoreError, type RestoreOptions, restoreArchive } from '../src/cli/restore'
import { createSqliteDb } from '../src/db/dialects'
import type { Db, Dialect } from '../src/db/schema'
import { nextLinkGeneration, REPAIR_MARGIN_MS } from '../src/domain/links'
import { emailHealthState } from '../src/domain/outbox'
import { openSecret, sealSecret } from '../src/security/secret-box'
import { createMemoryStore } from '../src/storage/memory'
import type { BlobStore } from '../src/storage/types'
import {
  dumpWithoutLinks,
  type Entry,
  entryJson,
  jsonEntry,
  jsonlEntry,
  jsonlRows,
  linkGeneration,
  readArchiveFile,
  rewriteArchive,
  writeArchiveFile,
} from './fixtures/archive-io'
import { buildMutationArchive } from './fixtures/backup-mutations'
import { seedOneRowPerTable } from './fixtures/backup-seed'
import { buildSchema4Archive, SCHEMA4_TICKETS } from './fixtures/schema4-archive'
import { closeAll, createTestContext, dialectsUnderTest, freshDb } from './helpers'

afterAll(closeAll)

const SECRET = 'test-secret-test-secret-test-secret-0123'
const OTHER_SECRET = 'another-secret-another-secret-0123456789'
const T = 1_700_000_000_000
const ATT_KEY = 'att/2023/11/00000000-0000-7000-8000-00000000000a'
const ATT_BYTES = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4, 5, 6])
const LONG_BODY = '长'.repeat(10_000) + 'x'.repeat(10_000)

const newDir = (p = 'st-restore-') => mkdtempSync(join(tmpdir(), p))

/** Puts into `inner`, counting calls; `fail` makes every put throw. */
function countingStore(inner: BlobStore = createMemoryStore(), fail = false) {
  const puts: string[] = []
  const store: BlobStore = {
    kind: inner.kind,
    put: async (key, data, type) => {
      puts.push(key)
      if (fail) throw new Error('disk full')
      await inner.put(key, data, type)
    },
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    check: () => inner.check(),
  }
  return { store, puts }
}

async function bytesOf(store: BlobStore, key: string): Promise<Uint8Array | null> {
  const o = await store.get(key)
  return o ? new Uint8Array(await new Response(o.body).arrayBuffer()) : null
}

/** Rich data set: every status, Chinese and emoji text, a 20,000-character message, NULLs, tags,
 * canned replies and sealed secrets in settings. */
async function seedRich(db: Db): Promise<void> {
  await seedOneRowPerTable(db, T)
  const category = await db.selectFrom('categories').select('id').executeTakeFirstOrThrow()
  let n = 10
  for (const status of TICKET_STATUSES) {
    n++
    await db
      .insertInto('tickets')
      .values({
        id: `rt-${status}`,
        number: n,
        requesterId: 'seed-u',
        subject: `工单 ${status} 🎫`,
        categoryId: category.id,
        priority: 'high',
        status,
        assigneeId: status === 'open' ? null : 'seed-u',
        contextJson: status === 'closed' ? null : '{"k":"值"}',
        createdAt: T - n,
        updatedAt: T - n,
        lastActivityAt: T - n,
        firstResponseAt: null,
        resolvedAt: status === 'resolved' ? T - 1 : null,
        closedAt: status === 'closed' ? T - 1 : null,
        lastUserReplyAt: null,
        lastAgentReplyAt: null,
      })
      .execute()
  }
  await db.updateTable('counters').set({ value: n }).where('name', '=', 'ticket_number').execute()
  await db
    .insertInto('messages')
    .values([
      {
        id: 'rt-m-zh',
        ticketId: 'rt-open',
        authorId: null,
        kind: 'reply',
        body: '你好，世界 👋🏽 it\'s "quoted"\nline two',
        eventJson: null,
        createdAt: T - 5,
      },
      {
        id: 'rt-m-long',
        ticketId: 'rt-open',
        authorId: 'seed-u',
        kind: 'reply',
        body: LONG_BODY,
        eventJson: null,
        createdAt: T - 4,
      },
    ])
    .execute()
  await db
    .insertInto('tags')
    .values({ id: 'rt-tag', name: '紧急', nameLower: '紧急', createdAt: T })
    .execute()
  await db.insertInto('ticketTags').values({ ticketId: 'rt-open', tagId: 'rt-tag' }).execute()
  await db
    .insertInto('cannedReplies')
    .values({
      id: 'rt-cr-team',
      ownerId: null,
      title: '团队',
      body: '🙏',
      createdBy: 'seed-u',
      createdAt: T,
      updatedAt: T,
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
      passwordSealed: await sealSecret(SECRET, 'smtp-password'),
    },
    resendApiKeySealed: null,
  }
  const limits = {
    turnstile: {
      enabled: true,
      siteKey: 'site',
      secretKeySealed: await sealSecret(SECRET, 'turnstile'),
    },
  }
  const userContext = { enabled: true, apiKeySealed: await sealSecret(SECRET, 'api-key') }
  await db
    .insertInto('settings')
    .values([
      { key: 'email', valueJson: JSON.stringify(email), updatedAt: T },
      { key: 'limits', valueJson: JSON.stringify(limits), updatedAt: T },
      { key: 'user_context', valueJson: JSON.stringify(userContext), updatedAt: T },
    ])
    .execute()
}

async function richSource(dialect: Dialect) {
  const db = await freshDb(dialect)
  await seedRich(db)
  const storage = createMemoryStore()
  await storage.put(ATT_KEY, ATT_BYTES, 'image/png')
  return { db, dialect, storage }
}

async function backupOf(
  source: { db: Db; dialect: Dialect; storage: BlobStore },
  includeAttachments = true,
): Promise<string> {
  const out = join(newDir(), 'backup.tar.gz')
  await backupToFile({
    env: { APP_SECRET: SECRET },
    out,
    includeAttachments,
    source: { db: source.db, dialect: source.dialect as 'sqlite' | 'postgres' },
    storage: source.storage,
  })
  return out
}

function restoreWith(file: string, o: Partial<RestoreOptions> = {}) {
  const logs: string[] = []
  const tmpDir = newDir('st-staging-')
  const run = restoreArchive({
    file,
    env: { APP_SECRET: SECRET },
    force: false,
    dropSecrets: false,
    skipAttachments: false,
    check: false,
    tmpDir,
    log: (m) => logs.push(m),
    // a store, so archives with attachments restore (none at all is refused: FB-I1)
    storage: createMemoryStore(),
    ...o,
  })
  return { run, logs, tmpDir }
}

async function expectRestoreError(p: Promise<unknown>, code: RestoreError['code']) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(RestoreError)
  expect((err as RestoreError).code).toBe(code)
  return err as RestoreError
}

/** A target that already holds data, so "untouched" is visible (and --force would wipe it). */
async function occupiedTarget(dialect: Dialect = 'sqlite') {
  const db = await freshDb(dialect)
  await seedOneRowPerTable(db, T + 1)
  return { db, before: await canonicalDump(db) }
}

let baseArchive: Promise<{ file: string; source: Db }> | undefined
/** A valid sqlite archive with an attachment, and its source database (built once). */
function baseWithSource(): Promise<{ file: string; source: Db }> {
  baseArchive ??= richSource('sqlite').then(async (s) => ({
    file: await backupOf(s),
    source: s.db,
  }))
  return baseArchive
}
const base = async () => (await baseWithSource()).file

describe.each(dialectsUnderTest())('restore (%s)', (dialect) => {
  test('round trip on the same dialect', async () => {
    const source = await richSource(dialect)
    const file = await backupOf(source)
    const target = await freshDb(dialect)
    const { store } = countingStore()
    const { run, tmpDir } = restoreWith(file, {
      target: { db: target, dialect: dialect as 'sqlite' | 'postgres' },
      storage: store,
    })
    const report = await run
    expect(report.ok).toBe(true)
    expect(report.secrets).toBe('kept')
    expect(report.attachments).toEqual({ restored: 1, missing: 0 })
    expect(report.tables.messages).toEqual({ rows: 3, dropped: 0, nulled: 0 })
    expect(await dumpWithoutLinks(target)).toEqual(await dumpWithoutLinks(source.db))
    expect(await bytesOf(store, ATT_KEY)).toEqual(ATT_BYTES)
    const long = await target
      .selectFrom('messages')
      .select('body')
      .where('id', '=', 'rt-m-long')
      .executeTakeFirstOrThrow()
    expect(long.body).toBe(LONG_BODY)
    // the sealed password still opens with the same APP_SECRET
    const email = await target
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'email')
      .executeTakeFirstOrThrow()
    const sealed = (JSON.parse(email.valueJson) as { smtp: { passwordSealed: string } }).smtp
    expect(await openSecret(SECRET, sealed.passwordSealed)).toBe('smtp-password')
    expect(readdirSync(tmpDir)).toEqual([])
  })

  test('restores into a freshly migrated empty database without --force', async () => {
    // Source without the default category and with its own counter value.
    const src = await freshDb(dialect)
    await src
      .insertInto('categories')
      .values({
        id: 'cat-x',
        nameZh: '其他',
        nameEn: 'Other',
        descriptionZh: null,
        descriptionEn: null,
        sort: 1,
        active: 1,
        createdAt: T,
        updatedAt: T,
      })
      .execute()
    await src.deleteFrom('categories').where('id', '!=', 'cat-x').execute()
    await src.updateTable('counters').set({ value: 7 }).execute()
    const file = await backupOf({ db: src, dialect, storage: createMemoryStore() }, false)

    const target = await freshDb(dialect)
    // only migration seed rows: the ticket counter and the default category
    expect(await target.selectFrom('counters').selectAll().execute()).toEqual([
      { name: 'ticket_number', value: 0 },
    ])
    expect((await target.selectFrom('categories').select('id').execute()).map((r) => r.id)).toEqual(
      ['00000000-0000-7000-8000-000000000001'],
    )
    const report = await restoreWith(file, {
      target: { db: target, dialect: dialect as 'sqlite' | 'postgres' },
    }).run
    expect(report.ok).toBe(true)
    expect(await target.selectFrom('counters').selectAll().execute()).toEqual([
      { name: 'ticket_number', value: 7 },
    ])
    expect((await target.selectFrom('categories').select('id').execute()).map((r) => r.id)).toEqual(
      ['cat-x'],
    )
    expect(await dumpWithoutLinks(target)).toEqual(await dumpWithoutLinks(src))
  })

  test('restores the Task 2 "mutations between steps" archive', async () => {
    const ctx = await createTestContext({ dialect })
    const { file, expected } = await buildMutationArchive(ctx)
    const target = await freshDb(dialect)
    const report = await restoreWith(file, {
      target: { db: target, dialect: dialect as 'sqlite' | 'postgres' },
    }).run
    expect(report.ok).toBe(true)
    expect(report.tables.team_members?.nulled).toBe(expected.teamMembersNulled)
    expect(report.tables.tickets?.nulled).toBe(expected.ticketsNulled)
    expect(report.tables.ticket_tags?.dropped).toBe(expected.ticketTagsDropped)
    for (const [t, r] of Object.entries(report.tables)) {
      if (t === 'team_members' || t === 'tickets') expect(r.dropped, t).toBe(0)
      else if (t === 'ticket_tags') expect(r.nulled, t).toBe(0)
      else expect([t, r.dropped, r.nulled]).toEqual([t, 0, 0])
    }
    const tm = await target
      .selectFrom('teamMembers')
      .select(['id', 'userId'])
      .where('id', '=', 'mut-tm')
      .executeTakeFirstOrThrow()
    expect(tm.userId).toBeNull()
    const ticket = await target
      .selectFrom('tickets')
      .select('assigneeId')
      .where('id', '=', 'seed-t')
      .executeTakeFirstOrThrow()
    expect(ticket.assigneeId).toBeNull()
    expect(await target.selectFrom('ticketTags').selectAll().execute()).toEqual([
      { ticketId: 'seed-t', tagId: 'seed-tag' },
    ])
  })
})

/** Throws on the `failAt`-th INSERT statement into `table` (counting from 1). */
function failingInsert(table: string, failAt: number): KyselyPlugin & { seen: () => number } {
  let n = 0
  return {
    seen: () => n,
    transformQuery({ node }: PluginTransformQueryArgs) {
      if (InsertQueryNode.is(node) && node.into?.table.identifier.name === table) {
        n++
        if (n === failAt) throw new Error(`injected failure on ${table} insert #${n}`)
      }
      return node
    },
    async transformResult({ result }: PluginTransformResultArgs) {
      return result
    },
  }
}

describe.each(dialectsUnderTest())('restore is atomic on the target (%s)', (dialect) => {
  test('a failure on a later page leaves the target exactly as it was', async () => {
    // 1,100 messages: three 500-row pages; the failure hits the second page, after the target's
    // tables were emptied and users, tickets and the first messages page were copied.
    const src = await freshDb(dialect)
    await seedRich(src)
    await src
      .insertInto('messages')
      .values(
        Array.from({ length: 1100 }, (_, i) => ({
          id: `bulk-${String(i).padStart(5, '0')}`,
          ticketId: 'rt-open',
          authorId: 'seed-u',
          kind: 'reply',
          body: `bulk ${i}`,
          eventJson: null,
          createdAt: T,
        })),
      )
      .execute()
    const file = await backupOf({ db: src, dialect, storage: createMemoryStore() }, false)

    const target = await freshDb(dialect)
    await seedOneRowPerTable(target, T + 1)
    const before = await canonicalDump(target)
    // messages has 7 columns: 14 rows per INSERT, 36 statements per 500-row page
    const plugin = failingInsert('messages', 40)
    const { run } = restoreWith(file, {
      target: { db: target.withPlugin(plugin), dialect: dialect as 'sqlite' | 'postgres' },
      force: true,
    })
    await expect(run).rejects.toThrow(/injected failure on messages insert #40/)
    expect(plugin.seen()).toBe(40)
    expect(await canonicalDump(target)).toEqual(before)
    expect((await target.selectFrom('users').select('id').execute()).map((r) => r.id)).toEqual([
      'seed-u',
    ])
    expect((await target.selectFrom('tickets').select('id').execute()).map((r) => r.id)).toEqual([
      'seed-t',
    ])
  })
})

describe('restore (sqlite)', () => {
  test('older backup is migrated forward', async () => {
    const dir = newDir()
    const { file } = await buildSchema4Archive(dir, SECRET)
    const target = await freshDb('sqlite')
    const { store } = countingStore()
    const report = await restoreWith(file, {
      target: { db: target, dialect: 'sqlite' },
      storage: store,
    }).run
    expect(report.ok).toBe(true)
    expect(report.schemaVersion).toBe(4)
    expect(Object.keys(report.tables)).not.toContain('tags')
    const tickets = await target
      .selectFrom('tickets')
      .select(['id', 'statusChangedAt', 'slaPausedMinutes'])
      .orderBy('id')
      .execute()
    const byId = new Map(tickets.map((t) => [t.id, t]))
    // 0005's backfill ran on the imported rows
    expect(byId.get(SCHEMA4_TICKETS.open.id)?.statusChangedAt).toBe(SCHEMA4_TICKETS.open.updatedAt)
    expect(byId.get(SCHEMA4_TICKETS.closed.id)?.statusChangedAt).toBe(
      SCHEMA4_TICKETS.closed.closedAt,
    )
    expect(byId.get(SCHEMA4_TICKETS.waitingUser.id)?.statusChangedAt).toBeGreaterThan(T)
    expect(byId.get(SCHEMA4_TICKETS.open.id)?.slaPausedMinutes).toBe(0)
    const att = await target.selectFrom('attachments').selectAll().executeTakeFirstOrThrow()
    expect(att.purgedAt).toBeNull()
    for (const t of ['tags', 'ticketTags', 'cannedReplies'] as const) {
      expect(await target.selectFrom(t).selectAll().execute(), t).toEqual([])
    }
    const applied = (
      await sql<{ name: string }>`SELECT name FROM d1_migrations`.execute(target)
    ).rows.map((r) => r.name)
    expect(applied).toEqual(expect.arrayContaining(['0005_workspace.sql', '0006_backup.sql']))
    expect(await target.selectFrom('counters').selectAll().execute()).toEqual([
      { name: 'ticket_number', value: 3 },
    ])
    expect(await bytesOf(store, 'att/2023/11/00000000-0000-7000-8000-0000000000b4')).toEqual(
      new Uint8Array([1, 2, 3]),
    )
  })

  describe('archive whitelist and integrity', () => {
    type Edit = (entries: Entry[]) => Entry[]
    const manifestOf = (es: Entry[]) => entryJson(es.find((e) => e.name === 'manifest.json'))
    const replace = (es: Entry[], name: string, e: Entry) =>
      es.map((x) => (x.name === name ? e : x))
    const beforeSummary = (es: Entry[], add: Entry) => {
      const i = es.findIndex((e) => e.name === 'summary.json')
      return [...es.slice(0, i), add, ...es.slice(i)]
    }
    const editManifest = (es: Entry[], f: (m: Record<string, unknown>) => void) => {
      const m = manifestOf(es)
      f(m)
      return replace(es, 'manifest.json', jsonEntry('manifest.json', m))
    }
    const editRows = (
      es: Entry[],
      name: string,
      f: (rows: Record<string, unknown>[]) => Record<string, unknown>[],
    ) => {
      const e = es.find((x) => x.name === name)
      if (!e) throw new Error(`no ${name}`)
      return replace(es, name, jsonlEntry(name, f(jsonlRows(e))))
    }
    /** A tar entry of another type ('1' hard link, '2' symlink), checksum recomputed. */
    const linkEntry = (name: string, type: '1' | '2'): Entry => {
      const raw = tarEntry(name, new Uint8Array(0), 1_700_000_000)
      raw[156] = type.charCodeAt(0)
      raw.fill(0x20, 148, 156)
      let sum = 0
      for (let i = 0; i < 512; i++) sum += raw[i] as number
      raw.set(new TextEncoder().encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148)
      return { name: `\u0000raw:${name}`, data: raw }
    }
    const cases: [string, Edit][] = [
      ['entry ../evil', (es) => beforeSummary(es, { name: '../evil', data: new Uint8Array(1) })],
      [
        'table outside BACKUP_TABLES',
        (es) => beforeSummary(es, jsonlEntry('tables/rate_limits/00001.jsonl', [])),
      ],
      [
        'table missing from manifest.tables',
        (es) =>
          editManifest(es, (m) => {
            m.tables = (m.tables as string[]).filter((t) => t !== 'tags')
          }),
      ],
      [
        'part name without 5 digits',
        (es) =>
          es.map((e) =>
            e.name === 'tables/users/00001.jsonl' ? { ...e, name: 'tables/users/1.jsonl' } : e,
          ),
      ],
      [
        'attachment entry healthz/probe',
        (es) => beforeSummary(es, { name: 'attachments/healthz/probe', data: new Uint8Array(1) }),
      ],
      [
        'attachment entry naming a backup segment',
        (es) =>
          beforeSummary(es, {
            name: 'attachments/backups/0190b000-0000-7000-8000-000000000001/00000.part',
            data: new Uint8Array(1),
          }),
      ],
      ['unknown file', (es) => beforeSummary(es, { name: 'notes.txt', data: new Uint8Array(1) })],
      [
        'symlink entry',
        (es) =>
          beforeSummary(
            es,
            linkEntry('attachments/att/2023/11/00000000-0000-7000-8000-00000000000b', '2'),
          ),
      ],
      ['hard link entry', (es) => beforeSummary(es, linkEntry('tables/users/00002.jsonl', '1'))],
      [
        'duplicate table part',
        (es) => {
          const users = es.find((e) => e.name === 'tables/users/00001.jsonl') as Entry
          const i = es.indexOf(users)
          return [...es.slice(0, i + 1), users, ...es.slice(i + 1)]
        },
      ],
      [
        'duplicate attachment entry',
        (es) => {
          const att = es.find((e) => e.name.startsWith('attachments/')) as Entry
          return beforeSummary(es, att)
        },
      ],
      [
        '__proto__ key in a row',
        (es) =>
          es.map((e) =>
            e.name === 'tables/users/00001.jsonl'
              ? {
                  name: e.name,
                  data: new TextEncoder().encode(
                    new TextDecoder().decode(e.data).replace('{', '{"__proto__":{"x":1},'),
                  ),
                }
              : e,
          ),
      ],
      [
        'row with an unknown column',
        (es) =>
          editRows(es, 'tables/users/00001.jsonl', (rows) =>
            rows.map((r, i) => (i === 0 ? { ...r, is_admin: 1 } : r)),
          ),
      ],
      [
        'row without its primary key',
        (es) => editRows(es, 'tables/users/00001.jsonl', (rows) => [...rows.slice(1), {}]),
      ],
      [
        'attachments row whose storage key is a backup segment',
        (es) =>
          editRows(es, 'tables/attachments/00001.jsonl', (rows) =>
            rows.map((r) => ({
              ...r,
              storage_key: 'backups/0190b000-0000-7000-8000-000000000001/00000.part',
            })),
          ),
      ],
      [
        'unknown format',
        (es) =>
          editManifest(es, (m) => {
            m.format = 'something-else'
          }),
      ],
      [
        'formatVersion 2',
        (es) =>
          editManifest(es, (m) => {
            m.formatVersion = 2
          }),
      ],
      [
        'newer schema',
        (es) =>
          editManifest(es, (m) => {
            m.schemaVersion = 7
            m.schemaMigration = '0007_future.sql'
          }),
      ],
      ['missing summary.json', (es) => es.filter((e) => e.name !== 'summary.json')],
      [
        'row count differs from summary.json',
        (es) => editRows(es, 'tables/users/00001.jsonl', (rows) => rows.slice(1)),
      ],
      [
        'manifest not first',
        (es) => [...es.filter((e) => e.name !== 'manifest.json'), es[0] as Entry],
      ],
    ]

    test('the base archive itself restores (control)', async () => {
      const { db } = await occupiedTarget()
      const report = await restoreWith(await base(), {
        target: { db, dialect: 'sqlite' },
        force: true,
      }).run
      expect(report.ok).toBe(true)
    })

    test.each(cases)('%s → exit 3, nothing written', async (_name, edit) => {
      const file = await rewriteArchive(await base(), join(newDir(), 'bad.tar.gz'), edit)
      const { db, before } = await occupiedTarget()
      const { store, puts } = countingStore()
      const { run, tmpDir } = restoreWith(file, {
        target: { db, dialect: 'sqlite' },
        storage: store,
        force: true,
      })
      const err = await run.then(
        () => null,
        (e: unknown) => e,
      )
      expect(err).toBeInstanceOf(RestoreError)
      expect((err as RestoreError).exitCode).toBe(3)
      expect(await canonicalDump(db)).toEqual(before)
      expect(readdirSync(tmpDir)).toEqual([])
      expect(puts).toEqual([])
    })

    const damaged: [string, (b: Buffer) => Buffer][] = [
      ['truncated at half', (b) => b.subarray(0, Math.floor(b.length / 2))],
      [
        'one flipped byte',
        (b) => {
          const c = Buffer.from(b)
          const i = Math.floor(c.length / 2)
          c[i] = (c[i] as number) ^ 0xff
          return c
        },
      ],
    ]
    test.each(damaged)('%s → exit 3, target untouched', async (_name, damage) => {
      const file = join(newDir(), 'damaged.tar.gz')
      writeFileSync(file, damage(readFileSync(await base())))
      const { db, before } = await occupiedTarget()
      const { store, puts } = countingStore()
      const { run, tmpDir } = restoreWith(file, {
        target: { db, dialect: 'sqlite' },
        storage: store,
        force: true,
      })
      await expectRestoreError(run, 'BACKUP_CORRUPT')
      expect(await canonicalDump(db)).toEqual(before)
      expect(readdirSync(tmpDir)).toEqual([])
      expect(puts).toEqual([])
    })

    test('newer backup is BACKUP_INCOMPATIBLE', async () => {
      const file = await rewriteArchive(await base(), join(newDir(), 'new.tar.gz'), (es) =>
        editManifest(es, (m) => {
          m.schemaVersion = 7
          m.schemaMigration = '0007_future.sql'
        }),
      )
      const err = await expectRestoreError(
        restoreWith(file, { check: true }).run,
        'BACKUP_INCOMPATIBLE',
      )
      expect(err.exitCode).toBe(3)
    })
  })

  test('non-empty target → exit 2 without --force; --force wipes and restores', async () => {
    const file = await base()
    const { db, before } = await occupiedTarget()
    await db.insertInto('rateLimits').values({ key: 'rl', windowStart: T, count: 1 }).execute()
    await db
      .insertInto('ticketPresence')
      .values({ ticketId: 'seed-t', userId: 'seed-u', mode: 'view', updatedAt: T })
      .execute()
    await sql`INSERT INTO backups (id, status, trigger, created_at, app_version, state_json,
      slice_rows, updated_at) VALUES ('0190b000-0000-7000-8000-0000000000aa', 'done', 'manual',
      ${T}, '0.0.0', 'null', 2000, ${T})`.execute(db)
    const err = await expectRestoreError(
      restoreWith(file, { target: { db, dialect: 'sqlite' } }).run,
      'TARGET_NOT_EMPTY',
    )
    expect(err.exitCode).toBe(2)
    expect(await canonicalDump(db)).toEqual(before)

    const report = await restoreWith(file, { target: { db, dialect: 'sqlite' }, force: true }).run
    expect(report.ok).toBe(true)
    const { source } = await baseWithSource()
    expect(await dumpWithoutLinks(db)).toEqual(await dumpWithoutLinks(source))
    expect(await db.selectFrom('rateLimits').selectAll().execute()).toEqual([])
    expect(await db.selectFrom('ticketPresence').selectAll().execute()).toEqual([])
    expect((await db.selectFrom('backups').select('id').execute()).map((r) => r.id)).toEqual([
      '0190b000-0000-7000-8000-0000000000aa',
    ])
  })

  test('a backup queued or running in the target fails as "superseded by restore", in the same transaction', async () => {
    const file = await base()
    const { db } = await occupiedTarget()
    const job = (id: string, status: string) =>
      sql`INSERT INTO backups (id, status, trigger, created_at, app_version, state_json,
        slice_rows, lease_until, step_started_at, updated_at) VALUES (${id}, ${status}, 'manual',
        ${T}, '0.0.0', 'null', 2000, ${T + 1}, ${T + 1}, ${T})`.execute(db)
    await job('0190b000-0000-7000-8000-0000000000a1', 'running')
    await job('0190b000-0000-7000-8000-0000000000a2', 'done')
    // a failing copy rolls the whole transaction back: the job is untouched
    const failing = restoreWith(file, {
      target: { db: db.withPlugin(failingInsert('messages', 1)), dialect: 'sqlite' },
      force: true,
    })
    await expect(failing.run).rejects.toThrow()
    const rows = () =>
      db
        .selectFrom('backups')
        .select(['id', 'status', 'errorCode', 'error', 'leaseUntil'])
        .orderBy('id')
        .execute()
    expect((await rows()).map((r) => r.status)).toEqual(['running', 'done'])

    const { run, logs } = restoreWith(file, { target: { db, dialect: 'sqlite' }, force: true })
    expect((await run).ok).toBe(true)
    expect(await rows()).toEqual([
      {
        id: '0190b000-0000-7000-8000-0000000000a1',
        status: 'failed',
        errorCode: 'STEP_FAILED',
        error: 'superseded by restore',
        leaseUntil: null,
      },
      {
        id: '0190b000-0000-7000-8000-0000000000a2',
        status: 'done',
        errorCode: null,
        error: null,
        leaseUntil: T + 1,
      },
    ])
    expect(logs.join('\n')).toMatch(/superseded by restore/)
  })

  test('different APP_SECRET → exit 4; --drop-secrets clears every sealed value', async () => {
    const file = await base()
    const env = { APP_SECRET: OTHER_SECRET }
    const target = await freshDb('sqlite')
    const err = await expectRestoreError(
      restoreWith(file, { env, target: { db: target, dialect: 'sqlite' } }).run,
      'SECRET_MISMATCH',
    )
    expect(err.exitCode).toBe(4)
    expect(err.message).toContain('--drop-secrets')
    expect(await target.selectFrom('users').selectAll().execute()).toEqual([])

    const report = await restoreWith(file, {
      env,
      target: { db: target, dialect: 'sqlite' },
      dropSecrets: true,
    }).run
    expect(report.secrets).toBe('dropped')
    const rows = await target.selectFrom('settings').select(['key', 'valueJson']).execute()
    const get = (k: string) =>
      JSON.parse(rows.find((r) => r.key === k)?.valueJson ?? 'null') as Record<string, unknown>
    expect(rows.some((r) => /Sealed":"/.test(r.valueJson))).toBe(false)
    expect(get('email')).toMatchObject({
      enabled: false,
      smtp: { passwordSealed: null },
      resendApiKeySealed: null,
    })
    expect(get('limits')).toMatchObject({
      turnstile: { enabled: false, secretKeySealed: null, siteKey: 'site' },
    })
    expect(get('user_context')).toEqual({ enabled: false, apiKeySealed: null })
    expect(
      await emailHealthState({
        db: target,
        env: { APP_SECRET: OTHER_SECRET } as never,
        now: () => T,
      }),
    ).toBe('disabled')
    // everything else came back
    expect((await canonicalDump(target)).messages).toHaveLength(3)
  })

  test('a secretCheck of another length is a mismatch, not a crash', async () => {
    const file = await rewriteArchive(await base(), join(newDir(), 'short.tar.gz'), (es) =>
      es.map((e) =>
        e.name === 'manifest.json'
          ? jsonEntry('manifest.json', { ...entryJson(e), secretCheck: 'abc' })
          : e,
      ),
    )
    await expectRestoreError(restoreWith(file, { check: true }).run, 'SECRET_MISMATCH')
  })

  test('manifest with secretCheck null → exit 4 unless --drop-secrets', async () => {
    const file = await rewriteArchive(await base(), join(newDir(), 'null.tar.gz'), (es) =>
      es.map((e) =>
        e.name === 'manifest.json'
          ? jsonEntry('manifest.json', { ...entryJson(e), secretCheck: null })
          : e,
      ),
    )
    const target = await freshDb('sqlite')
    await expectRestoreError(
      restoreWith(file, { target: { db: target, dialect: 'sqlite' } }).run,
      'SECRET_MISMATCH',
    )
    const report = await restoreWith(file, {
      target: { db: target, dialect: 'sqlite' },
      dropSecrets: true,
    }).run
    expect(report.secrets).toBe('dropped')
  })

  test('--check validates only and writes nothing', async () => {
    const { store, puts } = countingStore()
    const { run, tmpDir } = restoreWith(await base(), { check: true, storage: store })
    const report = await run
    expect(report.ok).toBe(true)
    expect(report.tables.users?.rows).toBe(1)
    // nothing is written: the archive's one attachment counts as not restored
    expect(report.attachments).toEqual({ restored: 0, missing: 1 })
    expect(puts).toEqual([])
    expect(readdirSync(tmpDir)).toEqual([])
  })

  test('--skip-attachments restores rows without blobs', async () => {
    const target = await freshDb('sqlite')
    const { store, puts } = countingStore()
    const report = await restoreWith(await base(), {
      target: { db: target, dialect: 'sqlite' },
      storage: store,
      skipAttachments: true,
    }).run
    expect(report.attachments).toEqual({ restored: 0, missing: 1 })
    expect(puts).toEqual([])
    expect(await target.selectFrom('attachments').select('storageKey').execute()).toEqual([
      { storageKey: ATT_KEY },
    ])
  })

  test('no storage configured: refused before anything is written (exit 1), unless --skip-attachments', async () => {
    // a database without even its migrations: any write would show
    const target = createSqliteDb(join(newDir(), 'empty.db'))
    const err = await restoreWith(await base(), {
      target: { db: target, dialect: 'sqlite' },
      storage: null,
    }).run.then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(UsageError)
    expect((err as UsageError).exitCode).toBe(1)
    expect((err as Error).message).toMatch(/1 attachments.*STORAGE_DRIVER.*--skip-attachments/)
    // the target was not touched (not even migrated)
    const tables = await sql<{ n: number }>`SELECT count(*) AS n FROM sqlite_master`.execute(target)
    expect(tables.rows[0]?.n).toBe(0)
    await target.destroy()
    // --to-d1-sql writes no file either
    const sqlFile = join(newDir(), 'x.sql')
    await expect(
      restoreWith(await base(), { toD1Sql: sqlFile, storage: null }).run,
    ).rejects.toThrow(UsageError)
    expect(existsSync(sqlFile)).toBe(false)
    // an archive without attachments needs no storage
    const { source } = await baseWithSource()
    const rowsOnly = await backupOf(
      { db: source, dialect: 'sqlite', storage: createMemoryStore() },
      false,
    )
    const ok = await restoreWith(rowsOnly, {
      target: { db: await freshDb('sqlite'), dialect: 'sqlite' },
      storage: null,
    }).run
    expect(ok.attachments).toEqual({ restored: 0, missing: 0 })
  })

  test('storage failure on put → exit 5', async () => {
    const target = await freshDb('sqlite')
    const { store } = countingStore(createMemoryStore(), true)
    const err = await expectRestoreError(
      restoreWith(await base(), { target: { db: target, dialect: 'sqlite' }, storage: store }).run,
      'STORAGE_FAILED',
    )
    expect(err.exitCode).toBe(5)
  })

  test('attachment whose message is missing is dropped with its blob (ruling P5-P2)', async () => {
    const file = await rewriteArchive(await base(), join(newDir(), 'orphan.tar.gz'), (es) => {
      const name = 'tables/attachments/00001.jsonl'
      const e = es.find((x) => x.name === name) as Entry
      const rows = jsonlRows(e).map((r) => ({ ...r, message_id: 'no-such-message' }))
      return es.map((x) => (x.name === name ? jsonlEntry(name, rows) : x))
    })
    const target = await freshDb('sqlite')
    const { store, puts } = countingStore()
    const report = await restoreWith(file, {
      target: { db: target, dialect: 'sqlite' },
      storage: store,
    }).run
    expect(report.tables.attachments).toEqual({ rows: 0, dropped: 1, nulled: 0 })
    expect(await target.selectFrom('attachments').selectAll().execute()).toEqual([])
    expect(puts).toEqual([])
  })

  test.each([true, false])(
    'an attachment row whose key is not an attachment key is left out of the backup, which restores (with attachments: %s)',
    async (withAttachments) => {
      const source = await richSource('sqlite')
      const bad = 'backups/0190b000-0000-7000-8000-0000000000cc/00000.part'
      await source.storage.put(bad, new Uint8Array([1, 2]), 'application/gzip')
      const good = await source.db
        .selectFrom('attachments')
        .selectAll()
        .where('storageKey', '=', ATT_KEY)
        .executeTakeFirstOrThrow()
      await source.db
        .insertInto('attachments')
        .values({ ...good, id: '0190b000-0000-7000-8000-0000000000cd', storageKey: bad })
        .execute()
      const out = join(newDir(), 'backup.tar.gz')
      const summary = await backupToFile({
        env: { APP_SECRET: SECRET },
        out,
        includeAttachments: withAttachments,
        source: { db: source.db, dialect: 'sqlite' },
        storage: source.storage,
      })
      expect(summary.attachments.skipped).toBe(1)
      expect(summary.tables.attachments).toBe(1)
      const target = await freshDb('sqlite')
      const { store, puts } = countingStore()
      const report = await restoreWith(out, {
        target: { db: target, dialect: 'sqlite' },
        storage: store,
      }).run
      expect(report.ok).toBe(true)
      expect(report.attachments).toEqual({ restored: withAttachments ? 1 : 0, missing: 0 })
      expect(await target.selectFrom('attachments').select('storageKey').execute()).toEqual([
        { storageKey: ATT_KEY },
      ])
      expect(puts.some((k) => k.startsWith('backups/'))).toBe(false)
    },
  )

  test('a valid hand-written archive with only a few tables restores', async () => {
    // manifest.tables may omit tables; missing parents make children drop or null.
    const entries = await readArchiveFile(await base())
    const m = entryJson(entries[0])
    const keep = ['counters', 'settings', 'users']
    const summary = entryJson(entries.find((e) => e.name === 'summary.json'))
    const out = join(newDir(), 'few.tar.gz')
    writeArchiveFile(out, [
      jsonEntry('manifest.json', { ...m, tables: keep, includeAttachments: false }),
      ...entries.filter((e) => keep.some((t) => e.name.startsWith(`tables/${t}/`))),
      jsonEntry('summary.json', {
        ...summary,
        tables: Object.fromEntries(
          keep.map((t) => [t, (summary.tables as Record<string, number>)[t]]),
        ),
        attachments: { count: 0, bytes: 0, missing: [] },
      }),
    ])
    const target = await freshDb('sqlite')
    const report = await restoreWith(out, { target: { db: target, dialect: 'sqlite' } }).run
    expect(Object.keys(report.tables)).toEqual(keep)
    // tables the backup does not list keep the staging migrations' seed rows only
    expect((await target.selectFrom('categories').select('id').execute()).map((r) => r.id)).toEqual(
      ['00000000-0000-7000-8000-000000000001'],
    )
    expect(await target.selectFrom('tickets').selectAll().execute()).toEqual([])
    expect(await target.selectFrom('users').select('id').execute()).toEqual([{ id: 'seed-u' }])
  })
})

describe('fix round 1', () => {
  /** The base archive with `links = { generation }` set in its settings. */
  async function withLinks(value: number | string): Promise<string> {
    const valueJson = typeof value === 'number' ? JSON.stringify({ generation: value }) : value
    return rewriteArchive(await base(), join(newDir(), 'links.tar.gz'), (es) => {
      const name = 'tables/settings/00001.jsonl'
      const rows = jsonlRows(es.find((e) => e.name === name) as Entry)
      const links = { key: 'links', updated_at: T, value_json: valueJson }
      const next = [...rows, links].sort((a, b) => String(a.key).localeCompare(String(b.key)))
      return es.map((e) => {
        if (e.name === name) return jsonlEntry(name, next)
        if (e.name !== 'summary.json') return e
        const sm = entryJson(e)
        const tables = sm.tables as Record<string, number>
        return jsonEntry('summary.json', {
          ...sm,
          tables: { ...tables, settings: (tables.settings ?? 0) + 1 },
        })
      })
    })
  }

  test('T6-3: restore raises the link generation to max(restored + 1, now)', async () => {
    const start = Date.now()
    const target = await freshDb('sqlite')
    await restoreWith(await withLinks(3), { target: { db: target, dialect: 'sqlite' } }).run
    const g = (await linkGeneration(target)) as number
    expect(g).toBeGreaterThanOrEqual(start)
    expect(g).toBeLessThanOrEqual(Date.now())

    // a stored generation already above the clock goes up by one
    const ahead = Date.now() + 1e9
    const target2 = await freshDb('sqlite')
    await restoreWith(await withLinks(ahead), { target: { db: target2, dialect: 'sqlite' } }).run
    expect(await linkGeneration(target2)).toBe(ahead + 1)

    // a backup without a links row gets one
    const target3 = await freshDb('sqlite')
    await restoreWith(await base(), { target: { db: target3, dialect: 'sqlite' } }).run
    expect(await linkGeneration(target3)).toBeGreaterThanOrEqual(start)
  })

  async function linksRow(db: Db): Promise<Record<string, unknown>> {
    const row = await db
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', 'links')
      .executeTakeFirstOrThrow()
    return JSON.parse(row.valueJson) as Record<string, unknown>
  }

  test('T6-3: an unreadable restored links row gets now + REPAIR_MARGIN_MS', async () => {
    const start = Date.now()
    const target = await freshDb('sqlite')
    await restoreWith(await withLinks('{not json'), { target: { db: target, dialect: 'sqlite' } })
      .run
    const g = (await linkGeneration(target)) as number
    expect(g).toBeGreaterThanOrEqual(start + REPAIR_MARGIN_MS)
    expect(g).toBeLessThanOrEqual(Date.now() + REPAIR_MARGIN_MS)
  })

  test('T6-3: a restored generation at the ceiling is clamped, never wrapped', async () => {
    const top = Number.MAX_SAFE_INTEGER - 1
    const target = await freshDb('sqlite')
    await restoreWith(await withLinks(top), { target: { db: target, dialect: 'sqlite' } }).run
    expect(await linkGeneration(target)).toBe(top)
    expect(nextLinkGeneration(top, Date.now())).toBe(top)
    expect(nextLinkGeneration(null, top)).toBe(top)
  })

  test('T6-3: the stored row is exactly { generation, nonce } with a new nonce', async () => {
    const backupNonce = '0190b000-0000-7000-8000-00000000abcd'
    const target = await freshDb('sqlite')
    await restoreWith(
      await withLinks(JSON.stringify({ generation: 3, nonce: backupNonce, extra: 1 })),
      { target: { db: target, dialect: 'sqlite' } },
    ).run
    const row = await linksRow(target)
    expect(Object.keys(row).sort()).toEqual(['generation', 'nonce'])
    expect(row.nonce).toMatch(/^[0-9a-f-]{36}$/)
    expect(row.nonce).not.toBe(backupNonce)
  })

  test('T6-3: the D1 SQL file carries a generation computed at export time', async () => {
    const start = Date.now()
    const out = join(newDir(), 'restore.sql')
    await restoreWith(await withLinks(3), { toD1Sql: out }).run
    const links = splitSqlStatements(readFileSync(out, 'utf8')).find(
      (s) => s.startsWith('INSERT INTO "settings"') && s.includes(`'links'`),
    )
    const g = Number(
      /\\"generation\\":(\d+)|"generation":(\d+)/
        .exec(links ?? '')
        ?.slice(1)
        .find(Boolean),
    )
    expect(g).toBeGreaterThanOrEqual(start)
    expect(g).toBeLessThanOrEqual(Date.now())
  })

  test('a file swapped before the import pass is held to the same rules', async () => {
    const good = await base()
    const bad = await rewriteArchive(good, join(newDir(), 'swap.tar.gz'), (es) => {
      const name = 'tables/attachments/00001.jsonl'
      const rows = jsonlRows(es.find((e) => e.name === name) as Entry).map((r) => ({
        ...r,
        storage_key: 'backups/0190b000-0000-7000-8000-000000000001/00000.part',
      }))
      return es.map((e) => (e.name === name ? jsonlEntry(name, rows) : e))
    })
    const file = join(newDir(), 'live.tar.gz')
    copyFileSync(good, file)
    const { db, before } = await occupiedTarget()
    const { store, puts } = countingStore()
    const run = restoreArchive({
      file,
      env: { APP_SECRET: SECRET },
      force: true,
      dropSecrets: false,
      skipAttachments: false,
      check: false,
      tmpDir: newDir('st-staging-'),
      storage: store,
      target: { db, dialect: 'sqlite' },
      log: (m) => {
        if (m.startsWith('importing rows')) copyFileSync(bad, file)
      },
    })
    const err = await expectRestoreError(run, 'BACKUP_CORRUPT')
    expect(err.message).toContain('invalid storage key')
    expect(await canonicalDump(db)).toEqual(before)
    expect(puts).toEqual([])
  })

  test('a different backup swapped in between passes is rejected', async () => {
    const other = await buildSchema4Archive(newDir(), SECRET)
    const file = join(newDir(), 'live.tar.gz')
    copyFileSync(await base(), file)
    const { db, before } = await occupiedTarget()
    const { run } = restoreWith(file, {
      target: { db, dialect: 'sqlite' },
      force: true,
      log: (m) => {
        if (m.startsWith('importing rows')) copyFileSync(other.file, file)
      },
    })
    const err = await expectRestoreError(run, 'BACKUP_CORRUPT')
    expect(err.message).toContain('the file changed')
    expect(await canonicalDump(db)).toEqual(before)
  })

  test('a file swapped before the attachment pass cannot write a non-attachment key', async () => {
    const good = await base()
    const bad = await rewriteArchive(good, join(newDir(), 'swap2.tar.gz'), (es) => {
      const i = es.findIndex((e) => e.name === 'summary.json')
      const probe = { name: 'attachments/healthz/probe', data: new Uint8Array([1]) }
      return [...es.slice(0, i), probe, ...es.slice(i)]
    })
    const file = join(newDir(), 'live.tar.gz')
    copyFileSync(good, file)
    const target = await freshDb('sqlite')
    const { store, puts } = countingStore()
    const { run } = restoreWith(file, {
      target: { db: target, dialect: 'sqlite' },
      storage: store,
      log: (m) => {
        if (m === 'restoring attachments') copyFileSync(bad, file)
      },
    })
    await expectRestoreError(run, 'BACKUP_CORRUPT')
    expect(puts).not.toContain('healthz/probe')
  })

  test('exit 5 after the commit; a --force re-run completes and the attachments land', async () => {
    const inner = createMemoryStore()
    let failNext = true
    const flaky: BlobStore = {
      kind: 'memory',
      put: async (k, d, t) => {
        if (failNext) {
          failNext = false
          throw new Error('bucket unavailable')
        }
        await inner.put(k, d, t)
      },
      get: (k) => inner.get(k),
      delete: (k) => inner.delete(k),
      check: async () => {},
    }
    const target = await freshDb('sqlite')
    const err = await expectRestoreError(
      restoreWith(await base(), { target: { db: target, dialect: 'sqlite' }, storage: flaky }).run,
      'STORAGE_FAILED',
    )
    expect(err.exitCode).toBe(5)
    // the database was committed before the attachment pass
    expect(await target.selectFrom('users').select('id').execute()).toEqual([{ id: 'seed-u' }])
    const report = await restoreWith(await base(), {
      target: { db: target, dialect: 'sqlite' },
      storage: flaky,
      force: true,
    }).run
    expect(report.attachments).toEqual({ restored: 1, missing: 0 })
    expect(await bytesOf(inner, ATT_KEY)).toEqual(ATT_BYTES)
  })

  test('a primary key repeated across parts is BACKUP_CORRUPT (exit 3)', async () => {
    const file = await rewriteArchive(await base(), join(newDir(), 'dup.tar.gz'), (es) => {
      const users = es.find((e) => e.name === 'tables/users/00001.jsonl') as Entry
      const i = es.indexOf(users)
      const again = { name: 'tables/users/00002.jsonl', data: users.data }
      return [...es.slice(0, i + 1), again, ...es.slice(i + 1)].map((e) => {
        if (e.name !== 'summary.json') return e
        const sm = entryJson(e)
        const tables = sm.tables as Record<string, number>
        return jsonEntry('summary.json', {
          ...sm,
          tables: { ...tables, users: (tables.users ?? 0) * 2 },
        })
      })
    })
    const { db, before } = await occupiedTarget()
    const { run, tmpDir } = restoreWith(file, { target: { db, dialect: 'sqlite' }, force: true })
    const err = await expectRestoreError(run, 'BACKUP_CORRUPT')
    expect(err.exitCode).toBe(3)
    expect(err.message).toContain('rows do not fit the schema')
    expect(await canonicalDump(db)).toEqual(before)
    expect(readdirSync(tmpDir)).toEqual([])
  })
})
