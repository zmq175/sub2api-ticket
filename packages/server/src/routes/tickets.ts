import { CreateTicketBody, ReplyBody, TICKET_STATUSES } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { z } from 'zod'
import { type AuthEnv, requireAuth } from '../auth/middleware'
import type { AppDeps } from '../deps'
import {
  closeTicket,
  createTicket,
  getTicketFor,
  listTicketsFor,
  replyToTicket,
} from '../domain/tickets'
import { AppError } from '../errors'

const ListQuery = z.object({
  status: z.enum(TICKET_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

function parseNumber(raw: string): number {
  if (!/^\d{1,15}$/.test(raw)) throw new AppError(404, 'TICKET_NOT_FOUND', 'Ticket not found')
  return Number(raw)
}

export function registerTicketRoutes(api: Hono, deps: AppDeps): void {
  const auth = requireAuth(deps)
  const t = api as unknown as Hono<AuthEnv>
  const viewer = (c: { get: (k: 'user' | 'role') => unknown }) =>
    ({ user: c.get('user'), role: c.get('role') }) as Parameters<typeof getTicketFor>[1]

  t.get('/tickets', auth, async (c) => {
    const q = ListQuery.parse(c.req.query())
    return c.json(await listTicketsFor(deps, c.get('user').id, q))
  })
  t.post('/tickets', auth, async (c) => {
    const body = CreateTicketBody.parse(await c.req.json())
    return c.json(await createTicket(deps, c.get('user'), body), 201)
  })
  t.get('/tickets/:number', auth, async (c) =>
    c.json(await getTicketFor(deps, viewer(c), parseNumber(c.req.param('number')))),
  )
  t.post('/tickets/:number/messages', auth, async (c) => {
    const body = ReplyBody.parse(await c.req.json())
    return c.json(
      await replyToTicket(deps, viewer(c), parseNumber(c.req.param('number')), body),
      201,
    )
  })
  t.post('/tickets/:number/close', auth, async (c) =>
    c.json(await closeTicket(deps, viewer(c), parseNumber(c.req.param('number')))),
  )
}
