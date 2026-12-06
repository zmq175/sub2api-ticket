// Background jobs shared by both runtimes. Workers-safe: no Node-only imports.

import type { AppDeps } from '../deps'
import { purgeOrphanAttachments } from '../domain/attachments'
import { sweepRateLimits } from '../domain/rate-limit'

export interface Job {
  name: string
  /** Returns counters to log. */
  run(deps: AppDeps): Promise<Record<string, number>>
}

/** Append new periodic jobs here. */
export const jobs: Job[] = [
  { name: 'purgeOrphanAttachments', run: (d) => purgeOrphanAttachments(d) },
  { name: 'sweepRateLimits', run: (d) => sweepRateLimits(d.db, d.now()) },
]

/** Runs every job in turn; a failing job is logged and never stops the others. */
export async function runScheduledJobs(deps: AppDeps, list: Job[] = jobs): Promise<void> {
  for (const job of list) {
    const started = Date.now()
    try {
      const result = await job.run(deps)
      deps.logger.info('scheduled job finished', {
        job: job.name,
        ...result,
        ms: Date.now() - started,
      })
    } catch (err) {
      deps.logger.error('scheduled job failed', { job: job.name, err, ms: Date.now() - started })
    }
  }
}

const FIRST_RUN_DELAY_MS = 60_000

/** Node-only periodic trigger (Workers use cron triggers). First run after 60s; never overlaps. */
export function startNodeScheduler(
  deps: AppDeps,
  intervalMs = 15 * 60_000,
  run: (deps: AppDeps) => Promise<void> = runScheduledJobs,
): { stop(): void } {
  let running = false
  let stopped = false
  let interval: ReturnType<typeof setInterval> | undefined
  const tick = async () => {
    if (running || stopped) return
    running = true
    try {
      await run(deps)
    } catch (err) {
      deps.logger.error('scheduler run failed', { err })
    } finally {
      running = false
    }
  }
  const first = setTimeout(() => {
    void tick()
    if (stopped) return
    interval = setInterval(() => void tick(), intervalMs)
    interval.unref()
  }, FIRST_RUN_DELAY_MS)
  first.unref()
  return {
    stop() {
      stopped = true
      clearTimeout(first)
      if (interval) clearInterval(interval)
    },
  }
}
