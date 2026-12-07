import {
  CreateTicketBody,
  MAX_PAGE_SIZE,
  RatingBody,
  ReplyBody,
  TICKET_STATUSES,
} from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { z } from 'zod'
import { type AuthEnv, allowScoped, requireAuth, scopeRestricted } from '../auth/middleware'
import type { AppDeps } from '../deps'
import { rateTicket } from '../domain/satisfaction'
import {
  closeTicket,
  createTicket,
  getTicketFor,
  listTicketsFor,
  parseTicketNumber as parseNumber,
  reopenTicket,
  replyToTicket,
} from '../domain/tickets'
import { clientIp } from '../security/client-ip'

const ListQuery = z.object({
  status: z.enum(TICKET_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
})

export function registerTicketRoutes(api: Hono, deps: AppDeps): void {
  const auth = requireAuth(deps)
  // Link sessions: this ticket only (see allowScoped).
  const ticketAuth = requireAuth(deps, allowScoped('ticket'))
  const t = api as unknown as Hono<AuthEnv>
  const viewer = (c: { get: (k: 'user' | 'role') => unknown }) =>
    ({ user: c.get('user'), role: c.get('role') }) as Parameters<typeof getTicketFor>[1]

  t.get('/tickets', auth, async (c) => {
    const q = ListQuery.parse(c.req.query())
    return c.json(await listTicketsFor(deps, c.get('user').id, q))
  })
  t.post('/tickets', auth, async (c) => {
    const body = CreateTicketBody.parse(await c.req.json())
    return c.json(
      await createTicket(deps, c.get('user'), body, clientIp(c, deps.clientIpSource)),
      201,
    )
  })
  t.get('/tickets/:number', ticketAuth, async (c) =>
    c.json(await getTicketFor(deps, viewer(c), parseNumber(c.req.param('number')))),
  )
  t.post('/tickets/:number/messages', ticketAuth, async (c) => {
    const body = ReplyBody.parse(await c.req.json())
    // A link session may only reply publicly: no internal notes, no status change (staff too).
    if (c.get('scope') && (body.kind !== 'public' || body.setStatus !== undefined)) {
      throw scopeRestricted()
    }
    return c.json(
      await replyToTicket(deps, viewer(c), parseNumber(c.req.param('number')), body),
      201,
    )
  })
  // Requester only (checked in the domain); link sessions may reopen their own ticket.
  t.post('/tickets/:number/reopen', ticketAuth, async (c) =>
    c.json(await reopenTicket(deps, viewer(c), parseNumber(c.req.param('number')))),
  )
  // Requester only, once (checked in the domain); link sessions may rate their own ticket.
  t.post('/tickets/:number/rating', ticketAuth, async (c) => {
    const body = RatingBody.parse(await c.req.json())
    return c.json(await rateTicket(deps, viewer(c), parseNumber(c.req.param('number')), body))
  })
  t.post('/tickets/:number/close', auth, async (c) =>
    c.json(await closeTicket(deps, viewer(c), parseNumber(c.req.param('number')))),
  )
}
