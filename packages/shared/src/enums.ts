export const ROLES = ['user', 'agent', 'admin'] as const
export type Role = (typeof ROLES)[number]

export const TICKET_STATUSES = [
  'open',
  'in_progress',
  'waiting_user',
  'resolved',
  'closed',
] as const
export type TicketStatus = (typeof TICKET_STATUSES)[number]

export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const
export type Priority = (typeof PRIORITIES)[number]

export const MESSAGE_KINDS = ['public', 'internal', 'event'] as const
export type MessageKind = (typeof MESSAGE_KINDS)[number]
