// Workers-safe entry point: must not import better-sqlite3 / pg (directly or transitively).
import { CamelCasePlugin, Kysely } from 'kysely'
import { D1Dialect } from 'kysely-d1'
import type { Database, Db } from './schema'

const bindings = new WeakMap<Db, D1Database>()

export function createD1Db(binding: D1Database): Db {
  const db = new Kysely<Database>({
    dialect: new D1Dialect({ database: binding }),
    plugins: [new CamelCasePlugin()],
  })
  bindings.set(db, binding)
  return db
}

export function getD1Binding(db: Db): D1Database {
  const b = bindings.get(db)
  if (!b) throw new Error('Db was not created with createD1Db')
  return b
}
