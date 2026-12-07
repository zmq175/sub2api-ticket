import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'

// Contract: src/backup/* is Workers-safe (the Workers bundle imports it); only the restore
// modules (src/backup/restore*.ts, ruled Node-only) may use Node built-ins or Node-only drivers.
const NODE_ONLY =
  /from\s+'(?:node:[^']+|better-sqlite3|pg|\.\.\/cli\/[^']+|\.\.\/db\/dialects|\.\.\/storage\/local)'/
const dir = join(import.meta.dirname, '..', 'src', 'backup')

test('src/backup stays Workers-safe (restore*.ts excepted)', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))
  expect(files.length).toBeGreaterThan(5)
  const offenders = files
    .filter((f) => !/^restore.*\.ts$/.test(f))
    .filter((f) => NODE_ONLY.test(readFileSync(join(dir, f), 'utf8')))
  expect(offenders).toEqual([])
})
