// Background jobs shared by both runtimes. Workers-safe: no Node-only imports.

import type { AppDeps } from '../deps'
import { purgeOrphanAttachments } from '../domain/attachments'
import { coalesceNotifications, deliverOutbox } from '../domain/outbox'
import { sweepRateLimits } from '../domain/rate-limit'

export interface Job {
  name: string
  /** Runs when the minute index `floor(at / 60000)` is a multiple of this. */
  everyMinutes: number
  /** Returns counters to log. */
  run(deps: AppDeps): Promise<Record<string, number>>
}

/**
 * Append new periodic jobs here. Order matters: jobs run one after another, so mail coalesced in a
 * tick is delivered in the same tick.
 */
export const jobs: Job[] = [
  { name: 'coalesceNotifications', everyMinutes: 1, run: (d) => coalesceNotifications(d) },
  { name: 'deliverOutbox', everyMinutes: 1, run: (d) => deliverOutbox(d) },
  // On D1 the cleanup cron stays inside 50 queries per invocation: purge ≤ 1 + 40, sweep ≤ 5.
  {
    name: 'purgeOrphanAttachments',
    everyMinutes: 15,
    run: (d) => purgeOrphanAttachments(d, d.dialect === 'd1' ? { batch: 40 } : {}),
  },
  {
    name: 'sweepRateLimits',
    everyMinutes: 15,
    run: (d) => sweepRateLimits(d.db, d.now(), 1000, d.dialect === 'd1' ? 5 : 10),
  },
]

/** Workers cron triggers (wrangler.jsonc). Each invocation runs only its own jobs. */
export const MINUTE_CRON = '* * * * *'
export const QUARTER_CRON = '*/15 * * * *'

/** The jobs a Workers cron trigger runs; null for a cron this code does not know. */
export function jobsForCron(cron: string, list: Job[] = jobs): Job[] | null {
  if (cron === MINUTE_CRON) return list.filter((j) => j.everyMinutes === 1)
  if (cron === QUARTER_CRON) return list.filter((j) => j.everyMinutes === 15)
  return null
}

const MINUTE = 60_000

/**
 * Runs, in order, every job due at `at` (epoch ms; Workers pass the cron `scheduledTime`).
 * A failing job is logged and never stops the others.
 */
export async function runScheduledJobs(
  deps: AppDeps,
  at: number = deps.now(),
  list: Job[] = jobs,
): Promise<void> {
  const minute = Math.floor(at / MINUTE)
  await runJobs(
    deps,
    list.filter((j) => minute % j.everyMinutes === 0),
  )
}

/** Runs the jobs one after another; a failing job is logged and never stops the others. */
export async function runJobs(deps: AppDeps, list: Job[]): Promise<void> {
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

/**
 * Node-only periodic trigger (Workers use cron triggers). First run after min(60 s, interval),
 * then every `intervalMs`; never overlaps (a tick that finds the previous run still going is
 * dropped). At the default 60 s interval jobs are scheduled on wall-clock minutes; any other
 * interval counts ticks as minutes (tick n → at = n × 60000), so `everyMinutes` means "every n
 * ticks" (used by e2e with 1 s ticks).
 */
export function startNodeScheduler(
  deps: AppDeps,
  intervalMs: number = deps.env.SCHEDULER_INTERVAL_MS,
  run: (deps: AppDeps, at: number) => Promise<void> = runScheduledJobs,
): { stop(): void } {
  let running = false
  let stopped = false
  let ticks = 0
  let interval: ReturnType<typeof setInterval> | undefined
  const tick = async () => {
    if (running || stopped) return
    running = true
    const at = intervalMs === MINUTE ? deps.now() : ticks * MINUTE
    ticks++
    try {
      await run(deps, at)
    } catch (err) {
      deps.logger.error('scheduler run failed', { err })
    } finally {
      running = false
    }
  }
  const first = setTimeout(
    () => {
      void tick()
      if (stopped) return
      interval = setInterval(() => void tick(), intervalMs)
      interval.unref()
    },
    Math.min(MINUTE, intervalMs),
  )
  first.unref()
  return {
    stop() {
      stopped = true
      clearTimeout(first)
      if (interval) clearInterval(interval)
    },
  }
}
