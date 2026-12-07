import { z } from 'zod'
import { attachmentIdsSchema } from './attachments'
import { PRIORITIES, TICKET_STATUSES } from './enums'

const codePointLength = (min: number, max: number) =>
  z.string().refine(
    (s) => {
      const n = [...s].length
      return n >= min && n <= max
    },
    { message: `length must be between ${min} and ${max} characters` },
  )

export const subjectSchema = z.string().trim().pipe(codePointLength(1, 200))
export const bodySchema = z.string().min(1).max(20000)

const prioritySchema = z.enum(PRIORITIES)
const statusSchema = z.enum(TICKET_STATUSES)

/** Largest value of a PostgreSQL `integer` column; bigger numbers would make PG error out (500). */
export const INT4_MAX = 2147483647
const contextString = z.string().max(200).optional()

export const ExchangeBody = z.object({
  token: z.string().min(1).max(4096),
  lang: z.string().max(16).optional(),
})

export const CreateTicketBody = z.object({
  subject: subjectSchema,
  categoryId: z.string(),
  priority: prioritySchema.default('normal'),
  body: bodySchema,
  attachmentIds: attachmentIdsSchema,
  /** Required while Turnstile is enabled (checked by the server). */
  turnstileToken: z.string().max(4096).optional(),
  context: z
    .object({
      apiKeyName: contextString,
      group: contextString,
      model: contextString,
      requestId: contextString,
      occurredAt: z.number().optional(),
    })
    .optional(),
})

export const ReplyBody = z
  .object({
    body: z.string().max(20000),
    attachmentIds: attachmentIdsSchema,
    kind: z.enum(['public', 'internal']).default('public'),
    setStatus: z.enum(['in_progress', 'waiting_user', 'resolved']).optional(),
  })
  .refine((v) => v.body.length >= 1 || v.attachmentIds.length > 0, {
    message: 'body is required unless attachments are present',
    path: ['body'],
  })

export const AgentPatchBody = z
  .object({
    status: statusSchema.optional(),
    priority: prioritySchema.optional(),
    categoryId: z.string().optional(),
    assigneeId: z.string().nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one field is required',
  })

export const TeamMemberBody = z
  .object({
    email: z.string().optional(),
    sub2apiUserId: z.number().int().min(1).max(INT4_MAX).optional(),
    role: z.enum(['agent', 'admin']),
  })
  .refine((v) => v.email !== undefined || v.sub2apiUserId !== undefined, {
    message: 'email or sub2apiUserId is required',
  })

export const CategoryBody = z.object({
  nameZh: z.string().min(1).max(50),
  nameEn: z.string().min(1).max(50),
  descriptionZh: z.string().max(500).optional(),
  descriptionEn: z.string().max(500).optional(),
  sort: z
    .number()
    .int()
    .min(-INT4_MAX - 1)
    .max(INT4_MAX)
    .default(0),
  active: z.boolean().default(true),
  /** New tickets in this category go to this active agent (beats round robin); null = none. */
  defaultAssigneeId: z.string().max(64).nullable().default(null),
})

export const MAX_PAGE_SIZE = 50

const msTimestamp = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

export const QueueQuery = z.object({
  view: z.enum(['unassigned', 'mine', 'waiting', 'sla_risk', 'all']).default('all'),
  status: statusSchema.optional(),
  priority: prioritySchema.optional(),
  categoryId: z.string().optional(),
  assigneeId: z.string().optional(),
  /** Tag name, case-insensitive; blank means no tag filter. */
  tag: z.string().max(100).optional(),
  /** Creation time range in epoch ms, both ends inclusive. */
  createdFrom: msTimestamp.optional(),
  createdTo: msTimestamp.optional(),
  /** `#123` / digits: ticket number; otherwise subject, requester email and message bodies. */
  q: z.string().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  // D1 allows at most 100 bound parameters per statement; keep pages small enough for batch lookups.
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
})
