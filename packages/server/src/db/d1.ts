// Workers-safe entry point: must not import better-sqlite3 / pg (directly or transitively).
import { CamelCasePlugin, Kysely, SqliteAdapter } from 'kysely'
import { D1Dialect } from 'kysely-d1'
import type { Database, Db } from './schema'

const bindings = new WeakMap<Db, D1Database>()

/**
 * Kysely (≥ 0.29) serializes every query of a single-connection SQLite dialect through an
 * in-process lock. D1 has no connection to share: every query is its own call on the binding, and
 * kysely-d1 has no transactions. On Workers the lock is also harmful: the Db lives as long as the
 * isolate, and a query waiting on a lock taken by another request (a backup step running in
 * `waitUntil`, say) awaits a promise from that request, which the runtime refuses to settle
 * ("This promise was created by a request that has since ended"). So D1 reports many connections
 * and Kysely takes no lock.
 */
class D1Adapter extends SqliteAdapter {
  override get supportsMultipleConnections(): boolean {
    return true
  }
}

class LockFreeD1Dialect extends D1Dialect {
  override createAdapter(): SqliteAdapter {
    return new D1Adapter()
  }
}

export function createD1Db(binding: D1Database): Db {
  const db = new Kysely<Database>({
    dialect: new LockFreeD1Dialect({ database: binding }),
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
