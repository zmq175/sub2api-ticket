import type { Role, WorkspaceSettings } from '@sub2api-ticket/shared'
import type { Expression, ExpressionBuilder, SqlBool } from 'kysely'
import type { Database } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { getWorkspaceSettings } from './workspace-settings'

/**
 * Agent visibility scope (`workspace.agentVisibility`). Under `assigned_and_unassigned`, members
 * with the agent role only see tickets assigned to them or to nobody; admins (and the `all`
 * setting) are unrestricted. Hidden tickets answer 404 TICKET_NOT_FOUND, never 403, so their
 * existence is not revealed.
 */
export interface VisibilityViewer {
  userId: string
  role: Role
}

/** A `where` callback over `tickets`. */
export type TicketFilter = (eb: ExpressionBuilder<Database, 'tickets'>) => Expression<SqlBool>

/** Filter for list queries; `null` when the viewer sees every ticket. */
export function visibleTo(
  viewer: VisibilityViewer,
  settings: WorkspaceSettings,
): TicketFilter | null {
  if (viewer.role !== 'agent' || settings.agentVisibility === 'all') return null
  return (eb) =>
    eb.or([eb('tickets.assigneeId', 'is', null), eb('tickets.assigneeId', '=', viewer.userId)])
}

/** Same rule as `visibleTo`, for a ticket already in memory (e.g. bulk actions). */
export function isVisible(
  viewer: VisibilityViewer,
  settings: WorkspaceSettings,
  ticket: { assigneeId: string | null },
): boolean {
  if (viewer.role !== 'agent' || settings.agentVisibility === 'all') return true
  return ticket.assigneeId === null || ticket.assigneeId === viewer.userId
}

/**
 * Throws 404 TICKET_NOT_FOUND when the ticket is hidden from the viewer. Reads the workspace
 * settings (one query) for agents only.
 */
export async function assertVisible(
  deps: Pick<AppDeps, 'db'>,
  viewer: VisibilityViewer,
  ticket: { assigneeId: string | null },
): Promise<void> {
  if (viewer.role !== 'agent') return
  if (!isVisible(viewer, await getWorkspaceSettings(deps), ticket)) {
    throw new AppError(404, 'TICKET_NOT_FOUND', 'Ticket not found')
  }
}
