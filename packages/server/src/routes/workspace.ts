import { BulkBody, TagsBody } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { type AuthEnv, requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import { runBulk } from '../domain/bulk'
import { listTags, setTicketTags } from '../domain/tags'
import { parseTicketNumber } from '../domain/tickets'

/** P4 agent workspace additions under /agent/*: tags and bulk actions. No link sessions. */
export function registerWorkspaceRoutes(api: Hono, deps: AppDeps): void {
  const a = api as unknown as Hono<AuthEnv>
  const guards = [requireAuth(deps), requireRole('agent', 'admin')] as const

  a.get('/agent/tags', ...guards, async (c) => c.json(await listTags(deps)))
  a.put('/agent/tickets/:number/tags', ...guards, async (c) => {
    const body = TagsBody.parse(await c.req.json())
    const tags = await setTicketTags(
      deps,
      { user: c.get('user'), role: c.get('role') },
      parseTicketNumber(c.req.param('number')),
      body.tags,
    )
    return c.json({ tags })
  })
  a.post('/agent/tickets/bulk', ...guards, async (c) => {
    const body = BulkBody.parse(await c.req.json())
    return c.json(await runBulk(deps, { user: c.get('user'), role: c.get('role') }, body))
  })
}
