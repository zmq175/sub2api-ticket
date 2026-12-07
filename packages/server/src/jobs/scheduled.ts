// Background jobs shared by both runtimes. Workers-safe: no Node-only imports.

import { backupTick } from '../backup/job'
import type { AppDeps } from '../deps'
import { purgeOrphanAttachments } from '../domain/attachments'
import { autoClose, autoResolve, slaWarnings } from '../domain/automation'
import { coalesceNotifications, deliverOutbox } from '../domain/outbox'
import { purgePresence } from '../domain/presence'
import { sweepRateLimits } from '../domain/rate-limit'
import { purgeRetention } from '../domain/retention'

export interface Job {
  name: string
  /** Runs when the minute index `floor(at / 60000)` is a multiple of this. */
  everyMinutes: number
  /**
   * Returns counters to log. `at` is the tick's scheduled time (Workers: the cron
   * `scheduledTime`; Node: the scheduler's tick time), for jobs that run less often than their
   * cron (see `firstTickOfHour`).
   */
  run(deps: AppDeps, at: number): Promise<Record<string, number>>
}

const MINUTE = 60_000

/**
 * True on the first 5-minute tick of each UTC hour (minute 0–4 of `at`): retention runs once an
 * hour, at no D1 cost on the other eleven ticks. A missed tick just waits for the next hour.
 */
export function firstTickOfHour(at: number): boolean {
  return Math.floor(at / MINUTE) % 60 < 5
}

/** Also started right away by the Workers entry on Paid, after an admin creates a backup. */
export const backupJob: Job = {
  name: 'backupTick',
  everyMinutes: 5,
  run: async (d) => ({ ...(await backupTick(d)) }),
}

/**
 * Append new periodic jobs here. Order matters: jobs run one after another, so on Node the
 * automation's notification events are coalesced, and mail coalesced in a tick is delivered, in
 * the same tick.
 */
export const jobs: Job[] = [
  // Automation (D1: ≤ 10 tickets per job and run; about 20 queries for the whole 5-minute cron).
  { name: 'slaWarnings', everyMinutes: 5, run: (d) => slaWarnings(d) },
  { name: 'autoResolve', everyMinutes: 5, run: (d) => autoResolve(d) },
  { name: 'autoClose', everyMinutes: 5, run: (d) => autoClose(d) },
  { name: 'purgePresence', everyMinutes: 5, run: (d) => purgePresence(d) },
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
  // Data retention, once an hour (D1: ≤ 6 queries, EXPECTED_RETENTION_D1_QUERIES; ≤ 10 R2
  // deletes; 0 queries on the other ticks).
  {
    name: 'purgeRetention',
    everyMinutes: 5,
    run: async (d, at): Promise<Record<string, number>> =>
      firstTickOfHour(at) ? { ...(await purgeRetention(d)) } : { skipped: 1 },
  },
  // Last, so a step the platform kills for CPU time (Workers Free) never stops the automation
  // run in the same invocation. D1: ≤ 13 queries (EXPECTED_BACKUP_D1_QUERIES).
  backupJob,
]

/** Workers cron triggers (wrangler.jsonc). Each invocation runs only its own jobs. */
export const MINUTE_CRON = '* * * * *'
export const QUARTER_CRON = '*/15 * * * *'
export const AUTOMATION_CRON = '*/5 * * * *'

const CRON_MINUTES: Record<string, number> = {
  [MINUTE_CRON]: 1,
  [QUARTER_CRON]: 15,
  [AUTOMATION_CRON]: 5,
}

/** The jobs a Workers cron trigger runs; null for a cron this code does not know. */
export function jobsForCron(cron: string, list: Job[] = jobs): Job[] | null {
  const every = CRON_MINUTES[cron]
  return every === undefined ? null : list.filter((j) => j.everyMinutes === every)
}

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
    at,
  )
}

/**
 * Runs the jobs one after another; a failing job is logged and never stops the others. `at` is
 * the tick's scheduled time, passed to each job.
 */
export async function runJobs(deps: AppDeps, list: Job[], at: number = deps.now()): Promise<void> {
  for (const job of list) {
    const started = Date.now()
    try {
      const result = await job.run(deps, at)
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
