import type { CompiledQuery } from 'kysely'
import { getD1Binding } from './d1'
import type { Db, Dialect } from './schema'

/**
 * Execute a batch of compiled queries atomically; returns the number of rows each statement
 * changed (0 when the driver reports none), so guarded writes can check that they landed.
 * The counts are meaningful only for INSERT / UPDATE / DELETE without RETURNING: for a SELECT or
 * a statement with RETURNING the drivers report nothing usable (or something that differs between
 * dialects), so never read a count for those. D1 has no interactive transactions, so it uses `binding.batch` (implicit transaction);
 * sqlite/postgres wrap the queries in a single transaction.
 */
export async function atomic(
  db: Db,
  dialect: Dialect,
  queries: CompiledQuery[],
): Promise<number[]> {
  if (queries.length === 0) return []
  if (dialect === 'd1') {
    const binding = getD1Binding(db)
    const results = await binding.batch(
      queries.map((q) => binding.prepare(q.sql).bind(...(q.parameters as unknown[]))),
    )
    return results.map((r) => Number(r.meta?.changes ?? 0))
  }
  return db.transaction().execute(async (trx) => {
    const changed: number[] = []
    for (const q of queries) {
      const r = await trx.executeQuery(q)
      changed.push(Number(r.numAffectedRows ?? 0))
    }
    return changed
  })
}
