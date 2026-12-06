import type { CompiledQuery } from 'kysely'
import { getD1Binding } from './d1'
import type { Db, Dialect } from './schema'

/**
 * Execute a batch of compiled queries atomically.
 * D1 has no interactive transactions, so it uses `binding.batch` (implicit transaction);
 * sqlite/postgres wrap the queries in a single transaction.
 */
export async function atomic(db: Db, dialect: Dialect, queries: CompiledQuery[]): Promise<void> {
  if (queries.length === 0) return
  if (dialect === 'd1') {
    const binding = getD1Binding(db)
    await binding.batch(
      queries.map((q) => binding.prepare(q.sql).bind(...(q.parameters as unknown[]))),
    )
    return
  }
  await db.transaction().execute(async (trx) => {
    for (const q of queries) await trx.executeQuery(q)
  })
}
