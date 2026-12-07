import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { sql } from 'kysely'
import { ZodError } from 'zod'
import { registerAuthRoutes } from './auth/routes'
import type { AppDeps } from './deps'
import { emailHealthState } from './domain/outbox'
import { AppError } from './errors'
import { registerAdminRoutes } from './routes/admin'
import { registerAdminSettingsRoutes } from './routes/admin-settings'
import { registerAgentRoutes } from './routes/agent'
import { registerAttachmentRoutes } from './routes/attachments'
import { registerBackupRoutes } from './routes/backups'
import { registerEmailRoutes, registerOneClickUnsubscribe } from './routes/email'
import { registerReportRoutes } from './routes/reports'
import { registerTicketRoutes } from './routes/tickets'
import { registerWorkspaceRoutes } from './routes/workspace'
import { securityHeaders } from './security/headers'

/** Largest accepted API request body. Generous for a 20 000-character ticket body in UTF-8. */
export const MAX_BODY_BYTES = 128 * 1024

/** Optional `mount` receives the `/api` sub-router; feature tasks register routes there. */
export function createApp(deps: AppDeps, mount?: (api: Hono, deps: AppDeps) => void): Hono {
  const app = new Hono()
  app.use('*', securityHeaders(new URL(deps.env.SUB2API_BASE_URL).origin))

  app.get('/healthz', async (c) => {
    // Both checks always run so the response (and logs) show every failing dependency.
    const [db, storage, email] = await Promise.all([
      sql`select 1`.execute(deps.db).then(
        () => true,
        (err) => {
          deps.logger.error('healthz db check failed', { err })
          return false
        },
      ),
      deps.storage.check().then(
        () => true,
        (err) => {
          deps.logger.error('healthz storage check failed', { err })
          return false
        },
      ),
      // Informational only: never affects `ok` or the status code.
      emailHealthState(deps).catch((err) => {
        deps.logger.error('healthz email check failed', { err })
        return 'failing' as const
      }),
    ])
    const ok = db && storage
    return c.json({ ok, db, storage, email }, ok ? 200 : 503)
  })

  const api = new Hono()
  // Before any route reads the body (including unauthenticated /auth/exchange): reject oversized
  // requests by Content-Length, or abort streaming once the limit is crossed.
  const jsonLimit = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) =>
      c.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' } }, 413),
  })
  // Uploads carry raw image bytes and have their own (larger) limit in the route.
  // The logo route enforces its own 100 KB limit and answers 422 LOGO_INVALID.
  api.use('*', (c, next) =>
    (c.req.method === 'POST' && c.req.path === '/api/attachments') ||
    (c.req.method === 'PUT' && c.req.path === '/api/admin/settings/general/logo')
      ? next()
      : jsonLimit(c, next),
  )
  registerAuthRoutes(api, deps)
  registerAdminRoutes(api, deps)
  registerAdminSettingsRoutes(api, deps)
  registerTicketRoutes(api, deps)
  registerAgentRoutes(api, deps)
  registerWorkspaceRoutes(api, deps)
  registerAttachmentRoutes(api, deps)
  registerEmailRoutes(api, deps)
  registerReportRoutes(api, deps)
  registerBackupRoutes(api, deps)
  mount?.(api, deps)
  api.all('*', (c) => c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404))
  app.route('/api', api)
  // RFC 8058 one-click target (POST only; GET /unsubscribe is the SPA page in each runtime).
  registerOneClickUnsubscribe(app, deps)

  app.onError((err, c) => {
    if (err instanceof AppError) {
      const error: Record<string, unknown> = { code: err.code, message: err.message }
      if (err.details !== undefined) error.details = err.details
      return c.json({ error }, err.status as 400)
    }
    if (err instanceof ZodError) {
      return c.json(
        { error: { code: 'VALIDATION_FAILED', message: 'Invalid request', details: err.issues } },
        400,
      )
    }
    if (err instanceof SyntaxError) {
      return c.json({ error: { code: 'VALIDATION_FAILED', message: 'Malformed JSON' } }, 400)
    }
    if (err instanceof HTTPException) {
      if (err.status === 400) {
        return c.json({ error: { code: 'VALIDATION_FAILED', message: err.message } }, 400)
      }
      return c.json({ error: { code: 'HTTP_ERROR', message: err.message } }, err.status)
    }
    deps.logger.error('unhandled error', { err })
    return c.json({ error: { code: 'INTERNAL', message: 'Internal server error' } }, 500)
  })
  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404))
  return app
}
