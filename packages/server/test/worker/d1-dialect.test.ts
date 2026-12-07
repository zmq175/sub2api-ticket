import { env } from 'cloudflare:workers'
import { sql } from 'kysely'
import { expect, test } from 'vitest'
import { createD1Db } from '../../src/db/d1'

// Kysely serializes queries through an in-process lock when the adapter supports only one
// connection. On Workers that lock is shared by every request of the isolate, and a query queued
// behind another request's query fails with "This promise was created by a request that has since
// ended" (seen as 500s on the backup page while a backup step ran). D1 must not take it.
test('the D1 Db takes no connection lock', async () => {
  const db = createD1Db(env.DB)
  expect(db.getExecutor().adapter.supportsMultipleConnections).toBe(true)
  const rows = await Promise.all(
    Array.from({ length: 8 }, (_, i) => sql<{ n: number }>`SELECT ${i} AS n`.execute(db)),
  )
  expect(rows.map((r) => r.rows[0]?.n)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
})
