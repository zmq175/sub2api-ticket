import type { TicketStatus } from '@sub2api-ticket/shared'
import { AppError } from '../errors'

export type TicketEvent =
  | { type: 'user_reply' }
  | { type: 'agent_reply'; setStatus?: 'in_progress' | 'waiting_user' | 'resolved' }
  | { type: 'agent_set_status'; to: TicketStatus }
  | { type: 'user_close' }
  /** The requester reopens a resolved ticket. */
  | { type: 'user_reopen' }

const invalid = (current: TicketStatus, ev: TicketEvent) =>
  new AppError(409, 'INVALID_TRANSITION', `Cannot apply ${ev.type} to a ${current} ticket`)

/** Pure ticket status transition. Throws 409 INVALID_TRANSITION for illegal moves. */
export function transition(
  current: TicketStatus,
  ev: TicketEvent,
  hasAssignee: boolean,
): TicketStatus {
  if (current === 'closed') throw invalid(current, ev)
  switch (ev.type) {
    case 'user_reply':
      return current === 'waiting_user' || current === 'resolved'
        ? hasAssignee
          ? 'in_progress'
          : 'open'
        : current
    case 'agent_reply':
      if (ev.setStatus) return ev.setStatus
      return current === 'open' ? 'in_progress' : current
    case 'agent_set_status':
      if (ev.to === current) throw invalid(current, ev)
      return ev.to
    case 'user_close':
      return 'closed'
    case 'user_reopen':
      if (current !== 'resolved') throw invalid(current, ev)
      return hasAssignee ? 'in_progress' : 'open'
  }
}
