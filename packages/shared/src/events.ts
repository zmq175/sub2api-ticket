import type { Priority, TicketStatus } from './enums'

/** Payload stored in `messages.event_json` for `kind: 'event'` messages and exposed as `MessageDto.event`. */
export type TicketEventPayload =
  | { type: 'status'; from: TicketStatus; to: TicketStatus }
  | { type: 'priority'; from: Priority; to: Priority }
  | {
      type: 'category'
      from: { id: string; nameZh: string; nameEn: string } | null
      to: { id: string; nameZh: string; nameEn: string }
    }
  | {
      type: 'assignee'
      from: { id: string; username: string } | null
      to: { id: string; username: string } | null
    }
