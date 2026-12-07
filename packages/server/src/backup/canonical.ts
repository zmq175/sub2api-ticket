// Workers-safe. A dialect-independent picture of all exported data, for comparing two databases
// (tests and `restore --check`): text sort order differs between dialects, so lines are re-sorted.
import type { Db } from '../db/schema'
import { encodeRow, readTablePage } from './rows'
import { BACKUP_TABLES } from './tables'

/** Orders strings by Unicode code point (plain `<` compares UTF-16 code units). */
function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i)
    const y = b.charCodeAt(i)
    if (x === y) continue
    // A surrogate encodes a code point above U+FFFF, so it sorts after every other unit.
    const sx = x >= 0xd800 && x <= 0xdfff
    const sy = y >= 0xd800 && y <= 0xdfff
    if (sx !== sy) return sx ? 1 : -1
    return x - y
  }
  return a.length - b.length
}

/** Every exported table: each row `encodeRow`-encoded, sorted by code point. */
export async function canonicalDump(db: Db): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  for (const spec of BACKUP_TABLES) {
    const lines: string[] = []
    let after: unknown[] | null = null
    do {
      const page = await readTablePage(db, spec, { after, limit: spec.pageRows, asOf: null })
      for (const r of page.rows) lines.push(encodeRow(r))
      after = page.last
    } while (after !== null)
    out[spec.name] = lines.sort(compareCodePoints)
  }
  return out
}
