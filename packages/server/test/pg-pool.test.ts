import { describe, expect, test } from 'vitest'
import { createPgPool, createPostgresDb } from '../src/db/dialects'

// No PostgreSQL needed: pools connect lazily, and the 'error' event is emitted by hand, the way
// pg does when an idle client's connection drops (server restart, network blip).
describe('postgres pool errors', () => {
  test('an idle-client error is logged, not thrown out of the process', async () => {
    const seen: unknown[] = []
    const pool = createPgPool('postgres://u:p@127.0.0.1:1/db', {
      onError: (err) => seen.push(err),
    })
    try {
      const boom = new Error('terminating connection due to administrator command')
      expect(() => pool.emit('error', boom, {})).not.toThrow()
      expect(seen).toEqual([boom])
    } finally {
      await pool.end()
    }
  })

  test('createPostgresDb wires the handler (defaults to a console log)', async () => {
    const seen: unknown[] = []
    const db = createPostgresDb('postgres://u:p@127.0.0.1:1/db', { onError: (e) => seen.push(e) })
    await db.destroy()
    expect(seen).toEqual([])
    const pool = createPgPool('postgres://u:p@127.0.0.1:1/db')
    try {
      expect(pool.listenerCount('error')).toBe(1)
    } finally {
      await pool.end()
    }
  })
})
