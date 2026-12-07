import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import pg from 'pg'
import { afterEach, beforeEach } from 'vitest'
import { createApp } from '../src/app'
import { createPostgresDb, createSqliteDb } from '../src/db/dialects'
import { migrateNode } from '../src/db/migrate'
import type { Db, Dialect } from '../src/db/schema'
import type { AppDeps, MailCapabilities, MailDeps } from '../src/deps'
import { NODE_MAIL_CAPABILITIES } from '../src/deps'
import { parseEnv } from '../src/env'
import { uuidv7 } from '../src/ids'
import { createLogger } from '../src/logging/logger'
import { connectNode } from '../src/mail/socket-node'
import type { ClientIpSource } from '../src/security/client-ip'
import { LINK_TTL_MS, signTicketLink } from '../src/security/ticket-link'
import { createMemoryStore } from '../src/storage/memory'
import type { BlobStore } from '../src/storage/types'
import { createFakeSub2api } from './fake-sub2api'

export { createFakeSub2api, type FakeSub2api } from './fake-sub2api'

export function migrationsDir(dialect: 'sqlite' | 'postgres'): string {
  return join(import.meta.dirname, '..', 'migrations', dialect)
}

export function dialectsUnderTest(): Dialect[] {
  return process.env.TEST_DATABASE_URL ? ['sqlite', 'postgres'] : ['sqlite']
}

const opened: Db[] = []
// dbs opened while a test body runs; released in afterEach so a file never holds many PG pools
let inTest = false
const testScoped: Db[] = []

beforeEach(() => {
  inTest = true
})

afterEach(async () => {
  inTest = false
  const dbs = testScoped.splice(0)
  await Promise.all(dbs.map(destroyQuietly))
})

async function destroyQuietly(db: Db): Promise<void> {
  const i = opened.indexOf(db)
  if (i >= 0) opened.splice(i, 1)
  try {
    await db.destroy()
  } catch {
    // already destroyed by the test itself
  }
}
const schemas: string[] = []

/** A new, isolated database; migrated to the latest version unless `migrate: false`. */
export async function freshDb(dialect: Dialect, { migrate = true } = {}): Promise<Db> {
  let db: Db
  if (dialect === 'sqlite') {
    db = createSqliteDb(':memory:')
  } else if (dialect === 'postgres') {
    const url = process.env.TEST_DATABASE_URL
    if (!url) throw new Error('TEST_DATABASE_URL is not set')
    const schema = `t_${randomBytes(8).toString('hex')}`
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      await admin.query(`CREATE SCHEMA ${schema}`)
    } finally {
      await admin.end()
    }
    schemas.push(schema)
    db = createPostgresDb(url, { searchPath: schema, max: 2 })
  } else {
    throw new Error('d1 is exercised by the Workers test pool, not freshDb')
  }
  opened.push(db)
  if (inTest && dialect === 'postgres') testScoped.push(db)
  if (migrate) await migrateNode(db, dialect, migrationsDir(dialect))
  return db
}

export async function closeAll(): Promise<void> {
  await Promise.all(opened.splice(0).map(destroyQuietly))
  const url = process.env.TEST_DATABASE_URL
  const dropped = schemas.splice(0)
  if (url && dropped.length > 0) {
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    try {
      for (const s of dropped) await admin.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`)
    } finally {
      await admin.end()
    }
  }
}

export async function createTestContext({
  dialect,
  storage,
  mailCapabilities,
  mail,
  clientIpSource = 'socket',
}: {
  dialect: Dialect
  storage?: BlobStore
  mailCapabilities?: MailCapabilities
  /** Defaults to the Node SMTP socket; pass `cloudflareSend` to fake the Cloudflare binding. */
  mail?: Partial<MailDeps>
  /** Defaults to the Node default (`socket`). */
  clientIpSource?: ClientIpSource
}) {
  const db = await freshDb(dialect)
  const logs: string[] = []
  let t = 1_700_000_000_000
  const sub2api = createFakeSub2api()
  const deps: AppDeps = {
    env: parseEnv({
      SUB2API_BASE_URL: 'https://sub2api.test',
      PUBLIC_URL: 'https://tickets.test',
      APP_SECRET: 'test-secret-test-secret-test-secret-0123',
      DB_DRIVER: dialect,
      DATABASE_URL: process.env.TEST_DATABASE_URL,
    }),
    db,
    dialect,
    fetch: (...a) => sub2api.fetch(...a),
    now: () => t,
    logger: createLogger('debug', (l) => logs.push(l)),
    storage: storage ?? createMemoryStore(),
    mailCapabilities: mailCapabilities ?? NODE_MAIL_CAPABILITIES,
    mail: { connect: connectNode, ...mail },
    clientIpSource,
  }
  return {
    app: createApp(deps),
    db,
    deps,
    sub2api,
    logs,
    advance: (ms: number) => {
      t += ms
    },
  }
}

export type TestContext = Awaited<ReturnType<typeof createTestContext>>

/** Registers a fake sub2api user, exchanges its token for a session, and grants the staff role if asked. */
export async function loginAs(
  ctx: TestContext,
  u: { id: number; email: string; role?: 'user' | 'agent' | 'admin' },
): Promise<{ session: string; userId: string }> {
  const role = u.role ?? 'user'
  const token = `tok-${u.id}`
  ctx.sub2api.addUser({
    token,
    id: u.id,
    email: u.email,
    role: role === 'admin' ? 'admin' : 'user',
  })
  const r = await ctx.app.request('/api/auth/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  if (r.status !== 200) throw new Error(`exchange failed: ${r.status}`)
  const b = (await r.json()) as { session: string; user: { id: string } }
  if (role === 'agent') {
    await ctx.db
      .insertInto('teamMembers')
      .values({
        id: uuidv7(),
        userId: b.user.id,
        sub2apiUserId: u.id,
        emailLower: u.email.toLowerCase(),
        role: 'agent',
        createdBy: null,
        createdAt: ctx.deps.now(),
      })
      .execute()
  }
  return { session: b.session, userId: b.user.id }
}

export async function seedCategory(ctx: TestContext, active = true): Promise<string> {
  const id = uuidv7()
  const now = ctx.deps.now()
  await ctx.db
    .insertInto('categories')
    .values({
      id,
      nameZh: '计费',
      nameEn: 'Billing',
      descriptionZh: null,
      descriptionEn: null,
      active: active ? 1 : 0,
      createdAt: now,
      updatedAt: now,
    })
    .execute()
  return id
}

/** POSTs `{ number, k }` to /api/auth/link (the deep-link exchange). */
export async function exchangeLink(
  ctx: TestContext,
  number: number,
  k: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return await ctx.app.request('/api/auth/link', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ number, k }),
  })
}

/** Signs a link code for (ticket, user) the way notification mails do and exchanges it
 *  (link generation 0 unless given: links never revoked). */
export async function linkSession(
  ctx: TestContext,
  t: { ticketId: string; number: number; userId: string; exp?: number; generation?: number },
): Promise<{ session: string; expiresAt: number }> {
  const k = await signTicketLink(ctx.deps.env.APP_SECRET, {
    ticketId: t.ticketId,
    userId: t.userId,
    exp: t.exp ?? ctx.deps.now() + LINK_TTL_MS,
    generation: t.generation ?? 0,
  })
  const r = await exchangeLink(ctx, t.number, k)
  if (r.status !== 200) throw new Error(`link exchange failed: ${r.status} ${await r.text()}`)
  return (await r.json()) as { session: string; expiresAt: number }
}
