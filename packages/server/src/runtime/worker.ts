// Cloudflare Workers entry. Must stay Workers-safe: never import db/dialects (native sqlite/pg).
import type { Hono } from 'hono'
import { createApp } from '../app'
import { createD1Db } from '../db/d1'
import { parseEnv } from '../env'
import { createLogger } from '../logging/logger'
import { securityHeaderValues } from '../security/headers'

export interface WorkerEnv {
  DB: D1Database
  /** Static SPA assets (wrangler `assets.binding`). */
  ASSETS: Fetcher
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

function isApiPath(pathname: string): boolean {
  return pathname === '/healthz' || pathname === '/api' || pathname.startsWith('/api/')
}

export default {
  async fetch(req: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const app = getApp(env)
    if (isApiPath(new URL(req.url).pathname)) return app.fetch(req, env, ctx)
    // SPA HTML is served by the assets layer, which bypasses Hono; add the same headers here
    // (CSP frame-ancestors is derived from SUB2API_BASE_URL, the single source of truth).
    const res = await env.ASSETS.fetch(req)
    const out = new Response(res.body, res)
    const origin = new URL(env.SUB2API_BASE_URL).origin
    for (const [k, v] of Object.entries(securityHeaderValues(origin))) out.headers.set(k, v)
    return out
  },
}
