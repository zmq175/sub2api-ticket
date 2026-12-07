// Cloudflare Workers entry. Must stay Workers-safe: never import db/dialects (native sqlite/pg).
import type { Hono } from 'hono'
import { createApp } from '../app'
import { createD1Db } from '../db/d1'
import { type AppDeps, type MailDeps, workerMailCapabilities } from '../deps'
import { parseEnv } from '../env'
import { backupJob, jobsForCron, runJobs, runScheduledJobs } from '../jobs/scheduled'
import { createLogger, redact } from '../logging/logger'
import { connectWorker } from '../mail/socket-worker'
import { securityHeaderValues } from '../security/headers'
import { createR2Store } from '../storage/r2'

export interface WorkerEnv {
  DB: D1Database
  /** Static SPA assets (wrangler `assets.binding`). */
  ASSETS: Fetcher
  /** Private R2 bucket for attachments (wrangler `r2_buckets`). */
  ATTACHMENTS: R2Bucket
  SUB2API_BASE_URL: string
  PUBLIC_URL: string
  /** Worker secret: `wrangler secret put APP_SECRET`. */
  APP_SECRET: string
  BOOTSTRAP_ADMIN_EMAILS?: string
  LOG_LEVEL?: string
  /** `free` (default) or `paid`: see WORKERS_PLAN in env.ts. */
  WORKERS_PLAN?: string
  /** Cloudflare Email `send_email` binding; its presence enables the cloudflare provider. */
  EMAIL?: SendEmail
}

/** Workers mail plumbing: TCP sockets for SMTP, and the EMAIL binding when it is configured. */
export function createWorkerMail(env: Pick<WorkerEnv, 'EMAIL'>): MailDeps {
  const binding = env.EMAIL
  return {
    connect: connectWorker,
    cloudflareSend: binding ? (m) => binding.send(m) : undefined,
  }
}

/** A required binding is absent from wrangler.jsonc: a deployment error, not a request error. */
class MissingBindingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MissingBindingError'
  }
}

// One app per isolate; rebuilt only if the env object identity changes.
let cached: { env: WorkerEnv; app: Hono; deps: AppDeps } | undefined

function getApp(env: WorkerEnv): { app: Hono; deps: AppDeps } {
  if (cached?.env === env) return cached
  if (!env.ATTACHMENTS) {
    throw new MissingBindingError(
      'R2 binding ATTACHMENTS is not configured — create the bucket and add r2_buckets to wrangler.jsonc',
    )
  }
  const parsed = parseEnv({
    SUB2API_BASE_URL: env.SUB2API_BASE_URL,
    PUBLIC_URL: env.PUBLIC_URL,
    APP_SECRET: env.APP_SECRET,
    BOOTSTRAP_ADMIN_EMAILS: env.BOOTSTRAP_ADMIN_EMAILS,
    LOG_LEVEL: env.LOG_LEVEL,
    WORKERS_PLAN: env.WORKERS_PLAN,
    DB_DRIVER: 'd1',
    STORAGE_DRIVER: 'r2',
  })
  const deps: AppDeps = {
    env: parsed,
    db: createD1Db(env.DB),
    dialect: 'd1',
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    logger: createLogger(parsed.LOG_LEVEL),
    storage: createR2Store(env.ATTACHMENTS),
    mailCapabilities: workerMailCapabilities(env.EMAIL != null),
    mail: createWorkerMail(env),
    clientIpSource: 'cf-connecting-ip',
  }
  cached = { env, app: createApp(deps), deps }
  return cached
}

/** Requests the Hono app answers; everything else (including GET /unsubscribe) is the SPA. */
function routesToApp(req: Request): boolean {
  const { pathname } = new URL(req.url)
  if (pathname === '/healthz' || pathname === '/api' || pathname.startsWith('/api/')) return true
  // RFC 8058 one-click unsubscribe (mail clients POST to the List-Unsubscribe URL).
  return req.method === 'POST' && pathname === '/unsubscribe'
}

/**
 * Workers Paid: an admin created or deleted a backup (POST /api/admin/backups, DELETE
 * /api/admin/backups/:id, accepted). Run the backup job now, after the response, instead of at
 * the next 5-minute cron; the job's lease keeps it from racing a cron tick.
 */
export function startsBackupNow(req: Request, res: Response): boolean {
  if (!res.ok) return false
  const { pathname } = new URL(req.url)
  if (req.method === 'POST') return pathname === '/api/admin/backups'
  return req.method === 'DELETE' && /^\/api\/admin\/backups\/[^/]+$/.test(pathname)
}

function logMisconfig(err: MissingBindingError): void {
  console.error(JSON.stringify({ level: 'error', msg: err.message }))
}

export default {
  async fetch(req: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    if (routesToApp(req)) {
      let app: Hono
      let deps: AppDeps
      try {
        ;({ app, deps } = getApp(env))
      } catch (err) {
        if (!(err instanceof MissingBindingError)) throw err
        logMisconfig(err)
        return Response.json(
          { error: { code: 'STORAGE_UNAVAILABLE', message: 'File storage is not configured' } },
          { status: 503 },
        )
      }
      const res = await app.fetch(req, env, ctx)
      if (deps.env.WORKERS_PLAN === 'paid' && startsBackupNow(req, res)) {
        ctx.waitUntil(runJobs(deps, [backupJob]))
      }
      return res
    }
    // SPA HTML is served by the assets layer, which bypasses Hono; add the same headers here
    // (CSP frame-ancestors is derived from SUB2API_BASE_URL, the single source of truth).
    const res = await env.ASSETS.fetch(req)
    const out = new Response(res.body, res)
    const origin = new URL(env.SUB2API_BASE_URL).origin
    for (const [k, v] of Object.entries(securityHeaderValues(origin))) out.headers.set(k, v)
    return out
  },
  async scheduled(controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext) {
    let deps: AppDeps
    try {
      deps = getApp(env).deps
    } catch (err) {
      if (!(err instanceof MissingBindingError)) {
        // No logger exists yet (env parsing is what failed): write the line ourselves, so the
        // reason shows in the Workers logs next to the failed invocation.
        console.error(
          JSON.stringify({
            level: 'error',
            msg: 'worker startup failed',
            data: redact({ cron: controller.cron, err }),
          }),
        )
        throw err
      }
      logMisconfig(err)
      return
    }
    // Three crons (wrangler.jsonc): the minute one coalesces and delivers mail, the 5-minute one
    // runs the automation (SLA warnings, auto-resolve/close, presence cleanup), the 15-minute one
    // cleans up; when several fire at once each invocation does only its own jobs, so each stays
    // inside D1's per-invocation query budget. An unknown cron falls back to minute scheduling.
    // Wall time: ≤ 15 min per cron invocation; one run delivers at most 10 mails × 45 s.
    const list = jobsForCron(controller.cron)
    if (!list) {
      deps.logger.warn('unknown cron trigger; running the jobs due by the minute instead', {
        cron: controller.cron,
      })
    }
    const at = controller.scheduledTime
    ctx.waitUntil(list ? runJobs(deps, list, at) : runScheduledJobs(deps, at))
  },
}
