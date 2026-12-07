import { AgentPatchBody, QueueQuery } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { type AuthEnv, allowScoped, requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import {
  getTicketFor,
  listQueue,
  parseTicketNumber as parseNumber,
  patchTicket,
} from '../domain/tickets'
import { listAssignees } from '../domain/users'

export function registerAgentRoutes(api: Hono, deps: AppDeps): void {
  const a = api as unknown as Hono<AuthEnv>
  const guards = [requireAuth(deps), requireRole('agent', 'admin')] as const
  // Link sessions: this ticket only (see allowScoped).
  const ticketGuards = [
    requireAuth(deps, allowScoped('ticket')),
    requireRole('agent', 'admin'),
  ] as const

  a.get('/agent/tickets', ...guards, async (c) => {
    const q = QueueQuery.parse(c.req.query())
    return c.json(await listQueue(deps, { user: c.get('user'), role: c.get('role') }, q))
  })
  a.get('/agent/tickets/:number', ...ticketGuards, async (c) =>
    c.json(
      await getTicketFor(
        deps,
        { user: c.get('user'), role: c.get('role') },
        parseNumber(c.req.param('number')),
      ),
    ),
  )
  a.patch('/agent/tickets/:number', ...guards, async (c) => {
    const body = AgentPatchBody.parse(await c.req.json())
    return c.json(
      await patchTicket(
        deps,
        { user: c.get('user'), role: c.get('role') },
        parseNumber(c.req.param('number')),
        body,
      ),
    )
  })
  a.get('/agent/assignees', ...guards, async (c) => c.json(await listAssignees(deps)))
}
