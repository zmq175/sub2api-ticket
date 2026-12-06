import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import pg from 'pg'
import { createPostgresDb, createSqliteDb } from '../src/db/dialects'
import { migrateNode } from '../src/db/migrate'
import type { Db, Dialect } from '../src/db/schema'

export function migrationsDir(dialect: 'sqlite' | 'postgres'): string {
  return join(import.meta.dirname, '..', 'migrations', dialect)
}

export function dialectsUnderTest(): Dialect[] {
  return process.env.TEST_DATABASE_URL ? ['sqlite', 'postgres'] : ['sqlite']
}

const opened: Db[] = []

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
}
