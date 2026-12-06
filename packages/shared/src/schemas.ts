import { z } from 'zod'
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

export const ExchangeBody = z.object({ token: z.string().min(1).max(4096) })

export const CreateTicketBody = z.object({
  subject: subjectSchema,
  categoryId: z.string(),
  priority: prioritySchema.default('normal'),
  body: bodySchema,
  context: z
    .object({
      apiKeyName: z.string().optional(),
      group: z.string().optional(),
      model: z.string().optional(),
      requestId: z.string().optional(),
      occurredAt: z.number().optional(),
    })
    .optional(),
})

export const ReplyBody = z.object({
  body: bodySchema,
  kind: z.enum(['public', 'internal']).default('public'),
  setStatus: z.enum(['in_progress', 'waiting_user', 'resolved']).optional(),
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
    sub2apiUserId: z.number().int().optional(),
    role: z.enum(['agent', 'admin']),
  })
  .refine((v) => v.email !== undefined || v.sub2apiUserId !== undefined, {
    message: 'email or sub2apiUserId is required',
  })

export const CategoryBody = z.object({
  nameZh: z.string().min(1).max(50),
  nameEn: z.string().min(1).max(50),
  descriptionZh: z.string().optional(),
  descriptionEn: z.string().optional(),
  sort: z.number().int().default(0),
  active: z.boolean().default(true),
})

export const QueueQuery = z.object({
  view: z.enum(['unassigned', 'mine', 'waiting', 'all']).default('all'),
  status: statusSchema.optional(),
  priority: prioritySchema.optional(),
  categoryId: z.string().optional(),
  assigneeId: z.string().optional(),
  q: z.string().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})
