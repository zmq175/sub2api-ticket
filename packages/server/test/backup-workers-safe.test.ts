import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'

// Contract (ruling T4-2): src/backup/* is Workers-safe (the Workers bundle imports it). Node
// built-ins, Node-only drivers and the command line (src/cli) never appear there, whether through
// `import … from`, a side-effect `import '…'`, a dynamic `import('…')` or `require('…')`.
const NODE_ONLY =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"`](?:node:[^'"`]+|better-sqlite3|pg|(?:\.\.\/)+cli\/[^'"`]*|\.\.\/db\/dialects|\.\.\/storage\/local)['"`]/
const dir = join(import.meta.dirname, '..', 'src', 'backup')

test('the guard pattern catches every import form', () => {
  for (const src of [
    `import { open } from 'node:fs/promises'`,
    `import 'node:fs'`,
    `const z = await import('node:zlib')`,
    `const x = require("node:crypto")`,
    `import BetterSqlite3 from 'better-sqlite3'`,
    `import pg from 'pg'`,
    `import { main } from '../cli/main'`,
    `export { x } from '../db/dialects'`,
  ]) {
    expect(NODE_ONLY.test(src), src).toBe(true)
  }
  for (const src of [`import { sql } from 'kysely'`, `import { x } from './pg-free'`]) {
    expect(NODE_ONLY.test(src), src).toBe(false)
  }
})

test('src/backup stays Workers-safe', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))
  expect(files.length).toBeGreaterThan(5)
  const offenders = files.filter((f) => NODE_ONLY.test(readFileSync(join(dir, f), 'utf8')))
  expect(offenders).toEqual([])
})
