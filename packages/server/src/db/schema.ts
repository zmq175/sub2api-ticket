import type { Generated, Kysely } from 'kysely'

export type Dialect = 'sqlite' | 'postgres' | 'd1'

// Timestamps are epoch milliseconds (bigint in PG, parsed to number). Booleans are 0/1.
export interface UsersTable {
  id: string
  sub2apiUserId: number
  email: string
  username: string
  sub2apiRole: string
  status: string
  locale: string | null
  createdAt: number
  updatedAt: number
}

export interface TeamMembersTable {
  id: string
  userId: string | null
  sub2apiUserId: number | null
  emailLower: string | null
  role: string
  active: Generated<number>
  createdBy: string | null
  createdAt: number
}

export interface CategoriesTable {
  id: string
  nameZh: string
  nameEn: string
  descriptionZh: string | null
  descriptionEn: string | null
  sort: Generated<number>
  active: Generated<number>
  createdAt: number
  updatedAt: number
}

export interface TicketsTable {
  id: string
  number: number
  requesterId: string
  subject: string
  categoryId: string
  priority: string
  status: string
  assigneeId: string | null
  contextJson: string | null
  createdAt: number
  updatedAt: number
  lastActivityAt: number
  firstResponseAt: number | null
  resolvedAt: number | null
  closedAt: number | null
  lastUserReplyAt: number | null
  lastAgentReplyAt: number | null
}

export interface MessagesTable {
  id: string
  ticketId: string
  authorId: string | null
  kind: string
  body: string
  eventJson: string | null
  createdAt: number
}

export interface AuditLogsTable {
  id: string
  actorId: string | null
  action: string
  targetType: string
  targetId: string
  dataJson: string | null
  createdAt: number
}

export interface CountersTable {
  name: string
  value: number
}

export interface RateLimitsTable {
  key: string
  windowStart: number
  count: number
}

export interface SettingsTable {
  key: string
  valueJson: string
  updatedAt: number
}

export interface AttachmentsTable {
  id: string
  uploaderId: string
  ticketId: string | null
  messageId: string | null
  storageKey: string
  mime: string
  size: number
  width: number | null
  height: number | null
  filename: string | null
  createdAt: number
  linkedAt: number | null
}

export interface NotificationPrefsTable {
  userId: string
  prefsJson: string
  updatedAt: number
}

export interface NotificationEventsTable {
  id: string
  ticketId: string
  recipientId: string
  kind: string
  actorId: string | null
  messageId: string | null
  payloadJson: string | null
  createdAt: number
  outboxId: string | null
}

export interface EmailOutboxTable {
  id: string
  kind: string
  ticketId: string | null
  recipientId: string | null
  toEmail: string
  locale: string
  subject: string
  textBody: string
  htmlBody: string
  headersJson: string
  status: string
  attempts: Generated<number>
  nextAttemptAt: number | null
  leaseUntil: number | null
  lastError: string | null
  providerMessageId: string | null
  createdAt: number
  sentAt: number | null
  updatedAt: number
}

export interface EmailTemplatesTable {
  kind: string
  locale: string
  subject: string
  body: string
  updatedAt: number
}

export interface Database {
  users: UsersTable
  teamMembers: TeamMembersTable
  categories: CategoriesTable
  tickets: TicketsTable
  messages: MessagesTable
  auditLogs: AuditLogsTable
  counters: CountersTable
  rateLimits: RateLimitsTable
  settings: SettingsTable
  attachments: AttachmentsTable
  notificationPrefs: NotificationPrefsTable
  notificationEvents: NotificationEventsTable
  emailOutbox: EmailOutboxTable
  emailTemplates: EmailTemplatesTable
}

export type Db = Kysely<Database>
