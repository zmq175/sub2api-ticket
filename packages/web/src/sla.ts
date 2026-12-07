import type { TicketSlaDto } from '@sub2api-ticket/shared'

export type SlaDue = { target: 'first_response' | 'resolution'; at: number }

/**
 * The deadline the ticket is running against: the first response until a staff member has replied
 * in public, then the resolution. Null when there is nothing to count down.
 */
export function nextDue(
  sla: TicketSlaDto | undefined,
  firstResponseAt: number | null,
): SlaDue | null {
  if (!sla || sla.state === 'none' || sla.state === 'met') return null
  if (firstResponseAt == null && sla.firstResponseDueAt != null) {
    return { target: 'first_response', at: sla.firstResponseDueAt }
  }
  return sla.resolveDueAt != null ? { target: 'resolution', at: sla.resolveDueAt } : null
}
