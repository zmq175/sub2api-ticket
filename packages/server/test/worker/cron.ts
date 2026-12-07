import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { vi } from 'vitest'
import worker, { type WorkerEnv } from '../../src/runtime/worker'
import { countingD1 } from './counting-d1'

export interface CronMeasure {
  /** D1 queries of the whole invocation (a batch counts once). */
  total: number
  /** D1 queries per job, from the counter at each "scheduled job finished/failed" log line. */
  perJob: Record<string, number>
  /** D1 `meta.rows_written` per job (the Free plan's daily write budget; index entries count). */
  writtenPerJob: Record<string, number>
  logs: { level: string; msg: string; data?: Record<string, unknown> }[]
}

/** The 5-minute cron's automation jobs (EXPECTED_AUTOMATION_D1_QUERIES covers their sum). */
export const AUTOMATION_JOBS = ['slaWarnings', 'autoResolve', 'autoClose', 'purgePresence']

export const sumOf = (m: CronMeasure, jobs: string[]) =>
  jobs.reduce((n, j) => n + (m.perJob[j] ?? 0), 0)

/** Runs one cron invocation on a counting D1 and splits the D1 queries by job. */
export async function runCronMeasured(
  cron: string,
  scheduledTime: number,
  e: WorkerEnv,
): Promise<CronMeasure> {
  const counted = countingD1(e.DB)
  const out: CronMeasure = { total: 0, perJob: {}, writtenPerJob: {}, logs: [] }
  let last = 0
  let lastWritten = 0
  const spy = vi.spyOn(console, 'log').mockImplementation((l: unknown) => {
    const rec = JSON.parse(String(l)) as CronMeasure['logs'][number]
    out.logs.push(rec)
    if (rec.msg === 'scheduled job finished' || rec.msg === 'scheduled job failed') {
      const n = counted.count()
      out.perJob[String(rec.data?.job)] = n - last
      last = n
      const w = counted.rowsWritten()
      out.writtenPerJob[String(rec.data?.job)] = w - lastWritten
      lastWritten = w
    }
  })
  try {
    const ctx = createExecutionContext()
    await worker.scheduled(
      createScheduledController({ scheduledTime, cron }),
      { ...e, DB: counted.db },
      ctx,
    )
    await waitOnExecutionContext(ctx)
  } finally {
    spy.mockRestore()
  }
  out.total = counted.count()
  return out
}
