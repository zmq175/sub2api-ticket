import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { jobsForCron } from '../src/jobs/scheduled'

const root = join(import.meta.dirname, '..', '..', '..')

// Both wrangler.jsonc files only use whole-line comments, so dropping them yields plain JSON.
const readJsonc = (path: string) =>
  JSON.parse(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n'),
  )
const config = readJsonc(join(import.meta.dirname, '..', 'wrangler.jsonc'))

/** Minimal run_worker_first matcher: `*` matches anything (incl. `/`), `!` patterns exclude. */
function runsWorkerFirst(patterns: string[], path: string): boolean {
  const re = (p: string) =>
    new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)
  const include = patterns.filter((p) => !p.startsWith('!')).some((p) => re(p).test(path))
  const exclude = patterns.filter((p) => p.startsWith('!')).some((p) => re(p.slice(1)).test(path))
  return include && !exclude
}

describe('wrangler.jsonc', () => {
  test('invocation logs are off and query strings are redacted (sub2api ?token=)', () => {
    expect(config.observability).toMatchObject({
      redact_query_string: true,
      logs: { invocation_logs: false },
    })
  })

  test('only hashed JS/CSS bypass the Worker; everything else gets security headers', () => {
    const p: string[] = config.assets.run_worker_first
    for (const path of [
      '/',
      '/?token=x',
      '/agent/t/1',
      '/assets/missing.png',
      '/assets/x',
      // RFC 8058 one-click POST must reach the Worker, not the static asset layer
      '/unsubscribe',
    ]) {
      expect(runsWorkerFirst(p, path)).toBe(true)
    }
    for (const path of ['/assets/index-abc123.js', '/assets/index-abc123.css']) {
      expect(runsWorkerFirst(p, path)).toBe(false)
    }
  })

  test('binds a private R2 bucket as ATTACHMENTS', () => {
    expect(config.r2_buckets).toEqual([
      { binding: 'ATTACHMENTS', bucket_name: 'sub2api-ticket-attachments' },
    ])
  })

  test('declares the minute (mail), 15-minute (cleanup) and 5-minute (automation) crons', () => {
    expect(config.triggers).toEqual({ crons: ['* * * * *', '*/15 * * * *', '*/5 * * * *'] })
    // each cron string selects its own jobs in scheduled()
    for (const cron of config.triggers.crons) expect(jobsForCron(cron)?.length).toBeGreaterThan(0)
    expect(config.r2_buckets.map((b: { binding: string }) => b.binding)).toContain('ATTACHMENTS')
  })
})

// The Deploy to Cloudflare button points at the repository root (packages/server depends on the
// shared and web workspace packages), so the root wrangler.jsonc must stay in step with the
// package one that local `deploy:cf`, the tests and CI use.
describe('root wrangler.jsonc (Deploy to Cloudflare button)', () => {
  const rootConfig = readJsonc(join(root, 'wrangler.jsonc'))
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  type D1 = { binding: string; database_id?: string; migrations_dir?: string }
  type R2 = { binding: string; bucket_name?: string }

  /**
   * Everything but the path fields (checked in 'root config paths resolve') and the account id,
   * so any other drift -- a new binding, key or value on one side -- fails.
   */
  const normalize = (c: Record<string, unknown>) => {
    const n = structuredClone(c) as {
      main?: string
      assets: Record<string, unknown>
      d1_databases: Record<string, unknown>[]
    }
    delete n.main
    delete n.assets.directory
    for (const d of n.d1_databases) {
      delete d.database_id
      delete d.migrations_dir
    }
    return n
  }

  test('root and package wrangler configs agree', () => {
    expect(normalize(rootConfig)).toEqual(normalize(config))
    expect(rootConfig.d1_databases.map((d: D1) => d.binding)).toEqual(['DB'])
    expect(rootConfig.r2_buckets.map((b: R2) => b.binding)).toEqual(['ATTACHMENTS'])
    expect(Object.keys(rootConfig.vars).sort()).toEqual([
      'BOOTSTRAP_ADMIN_EMAILS',
      'PUBLIC_URL',
      'SUB2API_BASE_URL',
      'WORKERS_PLAN',
    ])
    // empty means "no bootstrap admins" (env.ts parses '' to an empty list)
    expect(rootConfig.vars.BOOTSTRAP_ADMIN_EMAILS).toBe('')
    // safe on every plan: "paid" would exceed the Free plan's per-invocation limits
    expect(rootConfig.vars.WORKERS_PLAN).toBe('free')
  })

  test('root config has no account-specific ids', () => {
    // The Deploy flow provisions D1 (and R2) in the deployer's account; an id would point at ours.
    for (const d of rootConfig.d1_databases as D1[]) expect(d).not.toHaveProperty('database_id')
    expect(rootConfig).not.toHaveProperty('account_id')
    expect(rootConfig).not.toHaveProperty('routes')
    expect(rootConfig).not.toHaveProperty('route')
  })

  test('root config paths resolve', () => {
    expect(rootConfig.main).toBe('packages/server/src/runtime/worker.ts')
    expect(rootConfig.assets.directory).toBe('packages/web/dist')
    expect(rootConfig.d1_databases[0].migrations_dir).toBe('packages/server/migrations/sqlite')
    expect(existsSync(join(root, rootConfig.main))).toBe(true)
    expect(existsSync(join(root, 'packages/web'))).toBe(true) // dist is a build output
    expect(existsSync(join(root, rootConfig.d1_databases[0].migrations_dir, '0001_init.sql'))).toBe(
      true,
    )
    // both configs point at the same files
    const pkgDir = join(root, 'packages', 'server')
    expect(join(root, rootConfig.main)).toBe(join(pkgDir, config.main))
    expect(join(root, rootConfig.assets.directory)).toBe(join(pkgDir, config.assets.directory))
    expect(join(root, rootConfig.d1_databases[0].migrations_dir)).toBe(
      join(pkgDir, config.d1_databases[0].migrations_dir),
    )
  })

  test('.dev.vars.example declares exactly APP_SECRET, with how to generate it', () => {
    const text = readFileSync(join(root, '.dev.vars.example'), 'utf8')
    const lines = text.split('\n').filter((l) => l.trim() !== '')
    const assignments = lines.filter((l) => !l.trim().startsWith('#'))
    expect(assignments.map((l) => l.split('=')[0]?.trim())).toEqual(['APP_SECRET'])
    expect(lines.filter((l) => l.trim().startsWith('#')).join('\n')).toMatch(/openssl rand/)
  })

  test('package.json describes every secret and var shown on the deploy form', () => {
    const bindings = rootPkg.cloudflare?.bindings ?? {}
    // every var on the form plus the secret from .dev.vars.example
    for (const name of [...Object.keys(rootConfig.vars), 'APP_SECRET']) {
      expect(typeof bindings[name]?.description, name).toBe('string')
      expect(bindings[name].description.length, name).toBeGreaterThan(20)
    }
  })

  test('package.json build and deploy scripts (pre-filled by the Deploy flow)', () => {
    expect(rootPkg.scripts.build).toBe('pnpm --filter @sub2api-ticket/web build')
    expect(rootPkg.scripts['build:all']).toBe('pnpm -r build')
    // migrations by binding name, so a renamed database still migrates
    expect(rootPkg.scripts.deploy).toBe(
      'wrangler d1 migrations apply DB --remote && wrangler deploy',
    )
    expect(rootPkg.devDependencies.wrangler).toBeDefined()
  })
})
