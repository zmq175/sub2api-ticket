/**
 * Counts D1 queries the way the Workers limit does: every executed statement is one, a whole
 * `batch()` is one. Statements are passed to `batch()` unwrapped. `rowsRead()` and `rowsWritten()`
 * sum D1's `meta.rows_read` and `meta.rows_written` (what the Free plan's daily read and write
 * budgets count; a written index entry is a row written) over `all()`, `run()` and `batch()`
 * results.
 */
export function countingD1(db: D1Database): {
  db: D1Database
  count: () => number
  rowsRead: () => number
  rowsWritten: () => number
} {
  let n = 0
  let rows = 0
  let written = 0
  const addRows = (r: unknown) => {
    const meta = (r as { meta?: { rows_read?: number; rows_written?: number } } | null)?.meta
    rows += Number(meta?.rows_read ?? 0)
    written += Number(meta?.rows_written ?? 0)
    return r
  }
  const originals = new WeakMap<object, D1PreparedStatement>()
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target)
        if (typeof v !== 'function') return v
        if (prop === 'bind') return (...a: unknown[]) => wrap(v.apply(target, a))
        if (prop === 'all' || prop === 'run') {
          return async (...a: unknown[]) => {
            n++
            return addRows(await v.apply(target, a))
          }
        }
        if (prop === 'first' || prop === 'raw') {
          return (...a: unknown[]) => {
            n++
            return v.apply(target, a)
          }
        }
        return v.bind(target)
      },
    })
    originals.set(proxy, stmt)
    return proxy
  }
  const proxy = new Proxy(db, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target)
      if (prop === 'prepare') return (q: string) => wrap(target.prepare(q))
      if (prop === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          n++
          const results = await target.batch(stmts.map((s) => originals.get(s) ?? s))
          for (const r of results) addRows(r)
          return results
        }
      }
      if (prop === 'exec') {
        return (q: string) => {
          n++
          return target.exec(q)
        }
      }
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  return { db: proxy, count: () => n, rowsRead: () => rows, rowsWritten: () => written }
}
