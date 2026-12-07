/**
 * Counts D1 queries the way the Workers limit does: every executed statement is one, a whole
 * `batch()` is one. Statements are passed to `batch()` unwrapped.
 */
export function countingD1(db: D1Database): { db: D1Database; count: () => number } {
  let n = 0
  const originals = new WeakMap<object, D1PreparedStatement>()
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target)
        if (typeof v !== 'function') return v
        if (prop === 'bind') return (...a: unknown[]) => wrap(v.apply(target, a))
        if (prop === 'all' || prop === 'run' || prop === 'first' || prop === 'raw') {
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
        return (stmts: D1PreparedStatement[]) => {
          n++
          return target.batch(stmts.map((s) => originals.get(s) ?? s))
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
  return { db: proxy, count: () => n }
}
