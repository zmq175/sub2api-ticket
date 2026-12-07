import type {
  AttachmentDto,
  Priority,
  RequesterSummary,
  Role,
  StaffPrefsDto,
  TicketEventPayload,
  TicketRatingDto,
  TicketSlaDto,
  TicketStatus,
} from '@sub2api-ticket/shared'

export type SessionUser = { id: string; email: string; username: string; role: Role }
export type SessionScope = { ticketNumber: number }
export type SessionData = {
  session: string
  expiresAt: number
  user: SessionUser
  scope?: SessionScope | null
}

export type TicketDto = {
  id: string
  number: number
  numberLabel: string
  subject: string
  categoryId: string
  priority: Priority
  status: TicketStatus
  /** Staff responses add the sub2api id and the requester's ticket counts (`RequesterSummary`). */
  requester: { id: string; email: string; username: string } & Partial<RequesterSummary>
  assignee: { id: string; username: string } | null
  context: Record<string, unknown> | null
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  firstResponseAt: number | null
  resolvedAt: number | null
  closedAt: number | null
  /** Both views; null until the requester rates the ticket. */
  rating: TicketRatingDto | null
  /** Staff side only (omitted for requesters). */
  sla?: TicketSlaDto
  /** Staff side only (omitted for requesters). */
  tags?: string[]
}

/** A ticket as staff endpoints return it: SLA, tags and the requester summary are always set. */
export type StaffTicketDto = TicketDto & {
  requester: RequesterSummary
  sla: TicketSlaDto
  tags: string[]
}

export type MessageDto = {
  id: string
  kind: 'public' | 'internal' | 'event'
  body: string
  author: { id: string; username: string; isStaff: boolean } | null
  event: TicketEventPayload | null
  attachments: AttachmentDto[]
  createdAt: number
}

export type Paged<T> = { items: T[]; total: number; page: number; pageSize: number }
export type QueueResult = Paged<StaffTicketDto> & {
  counts: { unassigned: number; mine: number; waiting: number; sla_risk: number; all: number }
}

export type CategoryDto = {
  id: string
  nameZh: string
  nameEn: string
  descriptionZh: string | null
  descriptionEn: string | null
  sort: number
  active: boolean
  /**
   * Active agent new tickets in this category go to (beats round robin); null = none.
   * Omitted by the public `GET /api/categories` for requesters (staff and admin lists carry it).
   */
  defaultAssigneeId?: string | null
}

export type TeamMemberDto = {
  id: string
  userId: string | null
  email: string | null
  username: string | null
  sub2apiUserId: number | null
  role: 'agent' | 'admin'
  active: boolean
  pending: boolean
  /** Read-only overview of the member's own email preferences (defaults when never saved). */
  notificationPrefs: StaffPrefsDto
}

export type NotificationPrefKey = keyof StaffPrefsDto
export const NOTIFICATION_PREF_KEYS = [
  'newTicket',
  'assigned',
  'userReply',
  'replies',
  'slaWarning',
] as const satisfies readonly NotificationPrefKey[]

export type AssigneeDto = { id: string; username: string; email: string; role: Role }
