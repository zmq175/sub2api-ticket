import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import pg from 'pg'
import { createApp } from '../src/app'
import { createPostgresDb, createSqliteDb } from '../src/db/dialects'
import { migrateNode } from '../src/db/migrate'
import type { Db, Dialect } from '../src/db/schema'
import type { AppDeps } from '../src/deps'
import { parseEnv } from '../src/env'
import { createLogger } from '../src/logging/logger'
import { createFakeSub2api } from './fake-sub2api'

export { createFakeSub2api, type FakeSub2api } from './fake-sub2api'

export function migrationsDir(dialect: 'sqlite' | 'postgres'): string {
  return join(import.meta.dirname, '..', 'migrations', dialect)
}

export function dialectsUnderTest(): Dialect[] {
  return process.env.TEST_DATABASE_URL ? ['sqlite', 'postgres'] : ['sqlite']
}

const opened: Db[] = []
const schemas: string[] = []

export async function freshDb(dialect: Dialect): Promise<Db> {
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
    db = createPostgresDb(url, { searchPath: schema })
  } else {
    throw new Error('d1 is exercised by the Workers test pool, not freshDb')
  }
  opened.push(db)
  await migrateNode(db, dialect, migrationsDir(dialect))
  return db
}

export async function closeAll(): Promise<void> {
  await Promise.all(opened.splice(0).map((d) => d.destroy()))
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

export async function createTestContext({ dialect }: { dialect: Dialect }) {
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
