// Node only (node:fs). Shared by the server entry and the command line.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * The migration files of `dialect`: next to the bundle (`dist/*.js` -> `../migrations`) or, from
 * source (`src/db/`), two levels up.
 */
export function migrationsDir(dialect: 'sqlite' | 'postgres'): string {
  for (const rel of ['../migrations', '../../migrations']) {
    const p = resolve(import.meta.dirname, rel, dialect)
    if (existsSync(p)) return p
  }
  throw new Error(`migrations directory not found for ${dialect}`)
}
