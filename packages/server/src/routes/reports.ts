import { AuditQuery, StatsQuery } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { z } from 'zod'
import { type AuthEnv, requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import { auditCsv, listAudit } from '../domain/audit-query'
import { csvHeaders } from '../domain/csv'
import { computeStats, STATS_CSV_KINDS, statsCsv } from '../domain/stats'

const StatsCsvQuery = StatsQuery.extend({ kind: z.enum(STATS_CSV_KINDS) })

/** Reports: statistics (agents and admins) and the audit log (admins). No link sessions. */
export function registerReportRoutes(api: Hono, deps: AppDeps): void {
  const r = api as unknown as Hono<AuthEnv>
  const staff = [requireAuth(deps), requireRole('agent', 'admin')] as const
  const admin = [requireAuth(deps), requireRole('admin')] as const

  r.get('/stats', ...staff, async (c) => {
    const q = StatsQuery.parse(c.req.query())
    return c.json(await computeStats(deps, q.days))
  })
  r.get('/stats.csv', ...staff, async (c) => {
    const q = StatsCsvQuery.parse(c.req.query())
    return c.body(
      await statsCsv(deps, q.days, q.kind),
      200,
      csvHeaders(`stats-${q.kind}-${q.days}d.csv`),
    )
  })

  r.get('/admin/audit', ...admin, async (c) =>
    c.json(await listAudit(deps, AuditQuery.parse(c.req.query()))),
  )
  r.get('/admin/audit.csv', ...admin, async (c) =>
    c.body(await auditCsv(deps, AuditQuery.parse(c.req.query())), 200, csvHeaders('audit.csv')),
  )
}
