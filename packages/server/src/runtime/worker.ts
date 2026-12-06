// Cloudflare Workers entry. Must stay Workers-safe: never import db/dialects (native sqlite/pg).
import type { Hono } from 'hono'
import { createApp } from '../app'
import { createD1Db } from '../db/d1'
import { parseEnv } from '../env'
import { createLogger } from '../logging/logger'

export interface WorkerEnv {
  DB: D1Database
  SUB2API_BASE_URL: string
  PUBLIC_URL: string
  /** Worker secret: `wrangler secret put APP_SECRET`. */
  APP_SECRET: string
  BOOTSTRAP_ADMIN_EMAILS?: string
  LOG_LEVEL?: string
}

// One app per isolate; rebuilt only if the env object identity changes.
let cached: { env: WorkerEnv; app: Hono } | undefined

function getApp(env: WorkerEnv): Hono {
  if (cached?.env === env) return cached.app
  const parsed = parseEnv({
    SUB2API_BASE_URL: env.SUB2API_BASE_URL,
    PUBLIC_URL: env.PUBLIC_URL,
    APP_SECRET: env.APP_SECRET,
    BOOTSTRAP_ADMIN_EMAILS: env.BOOTSTRAP_ADMIN_EMAILS,
    LOG_LEVEL: env.LOG_LEVEL,
    DB_DRIVER: 'd1',
  })
  const app = createApp({
    env: parsed,
    db: createD1Db(env.DB),
    dialect: 'd1',
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    logger: createLogger(parsed.LOG_LEVEL),
  })
  cached = { env, app }
  return app
}

export default {
  fetch(req: Request, env: WorkerEnv, ctx: ExecutionContext): Response | Promise<Response> {
    return getApp(env).fetch(req, env, ctx)
  },
}
