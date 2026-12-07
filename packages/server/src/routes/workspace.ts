import { BulkBody, CannedBody, PresenceBody, TagsBody } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { type AuthEnv, requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import { runBulk } from '../domain/bulk'
import { createCanned, deleteCanned, listCanned, updateCanned } from '../domain/canned'
import { clearPresence, touchPresence } from '../domain/presence'
import { listTags, setTicketTags } from '../domain/tags'
import { parseTicketNumber, type Viewer } from '../domain/tickets'
import { fetchRequesterContext } from '../domain/user-context'

/**
 * P4 agent workspace additions under /agent/*: tags, bulk actions, canned replies, presence and
 * the optional sub2api requester context. No link sessions.
 */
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

  const viewer = (c: {
    get(k: 'user'): Viewer['user']
    get(k: 'role'): Viewer['role']
  }): Viewer => ({
    user: c.get('user'),
    role: c.get('role'),
  })
  a.get('/agent/canned', ...guards, async (c) => c.json(await listCanned(deps, viewer(c))))
  a.post('/agent/canned', ...guards, async (c) => {
    const body = CannedBody.parse(await c.req.json())
    return c.json(await createCanned(deps, viewer(c), body), 201)
  })
  a.patch('/agent/canned/:id', ...guards, async (c) => {
    const body = CannedBody.parse(await c.req.json())
    return c.json(await updateCanned(deps, viewer(c), c.req.param('id'), body))
  })
  a.delete('/agent/canned/:id', ...guards, async (c) => {
    await deleteCanned(deps, viewer(c), c.req.param('id'))
    return c.body(null, 204)
  })

  a.post('/agent/tickets/:number/presence', ...guards, async (c) => {
    const body = PresenceBody.parse(await c.req.json())
    return c.json(
      await touchPresence(deps, viewer(c), parseTicketNumber(c.req.param('number')), body.mode),
    )
  })
  a.delete('/agent/tickets/:number/presence', ...guards, async (c) => {
    await clearPresence(deps, viewer(c), parseTicketNumber(c.req.param('number')))
    return c.body(null, 204)
  })

  a.get('/agent/tickets/:number/requester-context', ...guards, async (c) =>
    c.json(await fetchRequesterContext(deps, viewer(c), parseTicketNumber(c.req.param('number')))),
  )
}
