import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { jobsForCron } from '../src/jobs/scheduled'

// wrangler.jsonc only uses whole-line comments, so dropping them yields plain JSON.
const config = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'wrangler.jsonc'), 'utf8')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n'),
)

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
