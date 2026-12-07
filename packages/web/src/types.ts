import type {
  AttachmentDto,
  Priority,
  Role,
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
  /** Staff responses add the sub2api id and the requester's ticket counts. */
  requester: {
    id: string
    email: string
    username: string
    sub2apiUserId?: number
    ticketCount?: number
    openCount?: number
  }
  assignee: { id: string; username: string } | null
  context: Record<string, unknown> | null
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  firstResponseAt: number | null
  resolvedAt: number | null
  closedAt: number | null
  /** Staff side only (users never get it). */
  sla?: TicketSlaDto
  rating?: TicketRatingDto | null
  /** Staff side only. */
  tags?: string[]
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
export type QueueResult = Paged<TicketDto> & {
  counts: { unassigned: number; mine: number; waiting: number; all: number; sla_risk?: number }
}

export type CategoryDto = {
  id: string
  nameZh: string
  nameEn: string
  descriptionZh?: string | null
  descriptionEn?: string | null
  sort: number
  active: boolean
  /** Active agent new tickets in this category go to (beats round robin). */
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
  /** Read-only overview of the member's own email preferences. */
  notificationPrefs?: Record<NotificationPrefKey, boolean>
}

export const NOTIFICATION_PREF_KEYS = [
  'newTicket',
  'assigned',
  'userReply',
  'replies',
  'slaWarning',
] as const
export type NotificationPrefKey = (typeof NOTIFICATION_PREF_KEYS)[number]

export type AssigneeDto = { id: string; username: string; email: string; role: Role }
