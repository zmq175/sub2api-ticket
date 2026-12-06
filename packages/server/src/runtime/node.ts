// Node entry (Docker / bare metal). Never imported by the Workers bundle.
import { existsSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { createApp } from '../app'
import { createPostgresDb, createSqliteDb } from '../db/dialects'
import { migrateNode } from '../db/migrate'
import type { Db } from '../db/schema'
import { type AppDeps, NODE_MAIL_CAPABILITIES } from '../deps'
import { type Env, parseEnv } from '../env'
import { startNodeScheduler } from '../jobs/scheduled'
import { createLogger, type Logger } from '../logging/logger'
import { connectNode } from '../mail/socket-node'
import { createLocalStore } from '../storage/local'
import { createS3Store } from '../storage/s3'
import type { BlobStore } from '../storage/types'

export interface NodeServer {
  url: string
  close(): Promise<void>
}

/** Migrations sit next to the bundle (`dist/node.js` -> `../migrations`) or, from source, two levels up. */
function migrationsDir(dialect: 'sqlite' | 'postgres'): string {
  for (const rel of ['../migrations', '../../migrations']) {
    const p = resolve(import.meta.dirname, rel, dialect)
    if (existsSync(p)) return p
  }
  throw new Error(`migrations directory not found for ${dialect}`)
}

function openDb(env: Env, logger: Logger): { db: Db; dialect: 'sqlite' | 'postgres' } {
  if (env.DB_DRIVER === 'sqlite') {
    const file = env.SQLITE_PATH
    if (file !== ':memory:' && !file.startsWith('file:')) {
      const parent = dirname(resolve(file))
      try {
        mkdirSync(parent, { recursive: true })
      } catch (err) {
        throw new Error(
          `cannot create SQLite directory ${parent} for SQLITE_PATH=${file}: ${(err as Error).message}`,
        )
      }
    }
    return { db: createSqliteDb(file), dialect: 'sqlite' }
  }
  if (env.DB_DRIVER === 'postgres') {
    // parseEnv guarantees DATABASE_URL for postgres. A dropped idle connection is logged, not fatal.
    const db = createPostgresDb(env.DATABASE_URL as string, {
      onError: (err) => logger.error('postgres pool error', { err }),
    })
    return { db, dialect: 'postgres' }
  }
  throw new Error('DB_DRIVER=d1 is only valid on Cloudflare Workers')
}

function openStorage(env: Env): BlobStore {
  if (env.STORAGE_DRIVER === 'local') {
    const dir = resolve(env.STORAGE_DIR)
    try {
      mkdirSync(dir, { recursive: true })
    } catch (err) {
      throw new Error(
        `cannot create attachment directory ${dir} for STORAGE_DIR=${env.STORAGE_DIR}: ${(err as Error).message}`,
      )
    }
    return createLocalStore(dir)
  }
  if (env.STORAGE_DRIVER === 's3') {
    // parseEnv guarantees the S3_* fields for s3.
    return createS3Store({
      endpoint: env.S3_ENDPOINT as string,
      bucket: env.S3_BUCKET as string,
      region: env.S3_REGION,
      accessKeyId: env.S3_ACCESS_KEY_ID as string,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY as string,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
    })
  }
  throw new Error('STORAGE_DRIVER=r2 is only valid on Cloudflare Workers')
}

export async function startNodeServer(
  env: Env,
  opts: { webDist?: string } = {},
): Promise<NodeServer> {
  const logger = createLogger(env.LOG_LEVEL)
  const webDist = resolve(opts.webDist ?? process.env.WEB_DIST ?? './web')
  const indexPath = join(webDist, 'index.html')
  // Fail before touching the database: without the SPA shell every page would be a 500.
  if (!existsSync(indexPath)) {
    throw new Error(
      `index.html not found at ${indexPath}; set WEB_DIST to the built web UI (packages/web/dist)`,
    )
  }
  const storage = openStorage(env)
  const { db, dialect } = openDb(env, logger)
  let server: ReturnType<typeof serve>
  let scheduler: { stop(): void }
  try {
    const applied = await migrateNode(db, dialect, migrationsDir(dialect))
    if (applied.length > 0) logger.info('migrations applied', { applied })

    const deps: AppDeps = {
      env,
      db,
      dialect,
      fetch: (input, init) => fetch(input, init),
      now: () => Date.now(),
      logger,
      storage,
      mailCapabilities: NODE_MAIL_CAPABILITIES,
      mail: { connect: connectNode },
      clientIpSource: env.TRUST_PROXY ? 'x-forwarded-for' : 'socket',
    }
    const api = createApp(deps)

    const root = relative(process.cwd(), webDist) || '.'

    // `api` registers the security-header middleware on '*', so it also wraps the static and
    // SPA-fallback handlers below (same headers on HTML as on API responses).
    const app = new Hono()
    app.route('/', api)
    app.use('*', serveStatic({ root }))
    app.get('*', async (c) => {
      const p = new URL(c.req.url).pathname
      if (p === '/api' || p.startsWith('/api/')) {
        return c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
      }
      return c.html(await readFile(indexPath, 'utf8'))
    })
    app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404))

    server = await new Promise<ReturnType<typeof serve>>((res, rej) => {
      const s = serve({ fetch: app.fetch, port: env.PORT }, () => res(s))
      s.once('error', rej)
    })
    scheduler = startNodeScheduler(deps, env.SCHEDULER_INTERVAL_MS)
  } catch (err) {
    await db.destroy()
    throw err
  }
  const port = (server.address() as AddressInfo).port
  logger.info('server listening', { port })

  let closing: Promise<void> | undefined
  return {
    url: `http://localhost:${port}`,
    close() {
      // Stop accepting new requests first, then release the database.
      closing ??= (async () => {
        scheduler.stop()
        await new Promise<void>((res) => {
          server.close(() => res())
          ;(server as Server).closeIdleConnections()
        })
        await db.destroy()
      })()
      return closing
    },
  }
}

async function main() {
  const env = parseEnv(process.env)
  const s = await startNodeServer(env)
  const shutdown = () => {
    s.close().then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
