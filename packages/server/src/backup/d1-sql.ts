// A restore as one SQL file for `wrangler d1 execute --file` (statement generation and splitting are
// Workers-safe; only `writeD1Sql` touches the file system, from the command line).
import { open } from 'node:fs/promises'
import type { Db } from '../db/schema'
import { readTablePage } from './rows'
import { BACKUP_TABLES, type TableSpec } from './tables'

/** D1 refuses statements over 100 KB; this leaves room for D1's own accounting. */
export const D1_STATEMENT_MAX_BYTES = 90_000
/** Literal bytes per `||` append of a value moved out of an oversized INSERT. */
export const D1_APPEND_MAX_BYTES = 60_000
/** Emptied first (they are not exported): presence rows reference tickets and users. */
export const D1_EXTRA_DELETES = ['ticket_presence', 'rate_limits'] as const

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`
const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength

function literal(col: string, v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v)
  if (typeof v === 'string') return quote(v)
  throw new Error(`d1 sql: column ${col} holds an unsupported ${typeof v} value`)
}

/** Bytes of one code point inside a quoted literal (`'` is doubled). */
function literalBytes(cp: number): number {
  if (cp === 0x27) return 2
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
}

/** `s` cut at code point boundaries into pieces whose quoted form is ≤ `max` bytes (quotes excluded). */
function pieces(s: string, max: number): string[] {
  const out: string[] = []
  let cur = ''
  let size = 0
  for (const ch of s) {
    const b = literalBytes(ch.codePointAt(0) as number)
    if (size + b > max && cur) {
      out.push(cur)
      cur = ''
      size = 0
    }
    cur += ch
    size += b
  }
  if (cur) out.push(cur)
  return out
}

/**
 * The statements restoring one row: a single INSERT, or, when that would exceed
 * D1_STATEMENT_MAX_BYTES, an INSERT with the largest string values emptied (largest first, until
 * it fits) followed by `UPDATE … SET col = col || '<piece>'` appends of ≤ D1_APPEND_MAX_BYTES each.
 */
export function rowStatements(spec: TableSpec, row: Record<string, unknown>): string[] {
  const cols = Object.keys(row)
  const lits = cols.map((c) => literal(c, row[c]))
  const head = `INSERT INTO ${ident(spec.name)} (${cols.map(ident).join(', ')}) VALUES (`
  const stmt = () => `${head}${lits.join(', ')});`
  const first = stmt()
  if (utf8Bytes(first) <= D1_STATEMENT_MAX_BYTES) return [first.slice(0, -1)]

  const sizes = lits.map(utf8Bytes)
  let total = utf8Bytes(first)
  const movable = cols
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => typeof row[c] === 'string' && !spec.pk.includes(c))
    .sort((a, b) => (sizes[b.i] as number) - (sizes[a.i] as number))
  const moved: string[] = []
  for (const { c, i } of movable) {
    if (total <= D1_STATEMENT_MAX_BYTES) break
    total -= (sizes[i] as number) - 2
    lits[i] = "''"
    moved.push(c)
  }
  if (total > D1_STATEMENT_MAX_BYTES) {
    throw new Error(`d1 sql: a ${spec.name} row does not fit one statement`)
  }
  const where = spec.pk.map((k) => `${ident(k)} = ${literal(k, row[k])}`).join(' AND ')
  const out = [stmt().slice(0, -1)]
  for (const c of moved) {
    for (const p of pieces(row[c] as string, D1_APPEND_MAX_BYTES)) {
      out.push(
        `UPDATE ${ident(spec.name)} SET ${ident(c)} = ${ident(c)} || ${quote(p)} WHERE ${where}`,
      )
    }
  }
  return out
}

/**
 * Every statement of a D1 restore of `staging` (no trailing semicolons): defer foreign keys, empty
 * the exported tables (and rate_limits, ticket_presence) in reverse order, insert every row in write
 * order, then raise the ticket counter to the highest ticket number.
 */
export async function* d1SqlStatements(staging: Db): AsyncGenerator<string> {
  yield 'PRAGMA defer_foreign_keys = true'
  for (const t of D1_EXTRA_DELETES) yield `DELETE FROM ${ident(t)}`
  for (const spec of [...BACKUP_TABLES].reverse()) yield `DELETE FROM ${ident(spec.name)}`
  for (const spec of BACKUP_TABLES) {
    let after: unknown[] | null = null
    do {
      const page = await readTablePage(staging, spec, { after, limit: 500, asOf: null })
      for (const row of page.rows) yield* rowStatements(spec, row)
      after = page.last
    } while (after !== null)
  }
  yield `UPDATE "counters" SET "value" = MAX("value", COALESCE((SELECT MAX("number") FROM "tickets"), 0)) WHERE "name" = 'ticket_number'`
}

/** Writes `d1SqlStatements(staging)` to `outFile`, one `;`-terminated statement per line. Node only. */
export async function writeD1Sql(staging: Db, outFile: string): Promise<{ statements: number }> {
  const fh = await open(outFile, 'w')
  try {
    let statements = 0
    let buf: string[] = []
    let size = 0
    for await (const s of d1SqlStatements(staging)) {
      buf.push(`${s};\n`)
      size += s.length
      statements++
      if (size > 1 << 20) {
        await fh.write(buf.join(''))
        buf = []
        size = 0
      }
    }
    await fh.write(buf.join(''))
    return { statements }
  } finally {
    await fh.close()
  }
}

/**
 * Splits SQL text into statements: `;` ends a statement outside '…', "…", `…` and […]; `--` and
 * `/* … *\/` comments are dropped. Feed text in any pieces through `push`, then call `end`. (No
 * support for trigger bodies, which contain `;`: neither this program nor D1 exports use them.)
 */
export class SqlSplitter {
  private cur = ''
  /** Inside a quote (its closing character), a comment, or nothing. */
  private mode: '' | "'" | '"' | '`' | ']' | '--' | '/*' = ''
  /** A character held back because it may start a two-character token (`--`, `/*`, `*\/`). */
  private hold = ''

  push(text: string): string[] {
    const out: string[] = []
    const s = this.hold + text
    this.hold = ''
    for (let i = 0; i < s.length; i++) {
      const c = s[i] as string
      const last = i === s.length - 1
      const m = this.mode
      if (m === '--') {
        if (c === '\n') {
          this.mode = ''
          this.cur += '\n'
        }
        continue
      }
      if (m === '/*') {
        if (c === '*') {
          if (last) {
            this.hold = c
            break
          }
          if (s[i + 1] === '/') {
            this.mode = ''
            this.cur += ' '
            i++
          }
        }
        continue
      }
      if (m !== '') {
        this.cur += c
        if (c === m) this.mode = ''
        continue
      }
      if (c === '-' || c === '/') {
        if (last) {
          this.hold = c
          break
        }
        const n = s[i + 1]
        if (c === '-' && n === '-') {
          this.mode = '--'
          i++
          continue
        }
        if (c === '/' && n === '*') {
          this.mode = '/*'
          i++
          continue
        }
        this.cur += c
        continue
      }
      if (c === "'" || c === '"' || c === '`') this.mode = c
      else if (c === '[') this.mode = ']'
      if (c === ';') {
        const st = this.cur.trim()
        if (st) out.push(st)
        this.cur = ''
        continue
      }
      this.cur += c
    }
    return out
  }

  end(): string[] {
    const tail = this.hold
    this.hold = ''
    const out = tail ? this.push(`${tail}\n`) : []
    // A last statement without `;` (or cut inside a quote: the database reports that one).
    const st = this.cur.trim()
    this.cur = ''
    this.mode = ''
    if (st) out.push(st)
    return out
  }
}

export function splitSqlStatements(text: string): string[] {
  const sp = new SqlSplitter()
  return [...sp.push(text), ...sp.end()]
}
