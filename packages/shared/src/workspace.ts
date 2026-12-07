import { z } from 'zod'
import { LOCALES } from './email'
import { type Priority, TICKET_STATUSES } from './enums'
import { MAX_PAGE_SIZE } from './schemas'

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

/** Most tickets one bulk action may touch. */
export const MAX_BULK = 20
/** A ticket is "at risk" when its earliest open deadline is this close (or already passed). */
export const SLA_RISK_WINDOW_MS = 3_600_000
/** A presence mark expires this long after its last report (clients report every 15 s). */
export const PRESENCE_TTL_MS = 45_000
/** Tags per ticket, and the tag name length after trimming (code points). */
export const MAX_TAGS_PER_TICKET = 10
export const MAX_TAG_LENGTH = 32
/** Largest accepted logo, in bytes. */
export const LOGO_MAX_BYTES = 100 * 1024
export const LOGO_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export type LogoMime = (typeof LOGO_MIME_TYPES)[number]

export interface SlaTarget {
  firstResponseMinutes: number
  resolveMinutes: number
}
/** Business minutes per priority. */
export const DEFAULT_SLA_TARGETS: Record<Priority, SlaTarget> = {
  urgent: { firstResponseMinutes: 60, resolveMinutes: 480 },
  high: { firstResponseMinutes: 240, resolveMinutes: 1440 },
  normal: { firstResponseMinutes: 480, resolveMinutes: 2880 },
  low: { firstResponseMinutes: 1440, resolveMinutes: 5760 },
}

// ---------------------------------------------------------------------------------------------
// Settings (PUT bodies: complete objects, strict; GET returns the DTO)
// ---------------------------------------------------------------------------------------------

/** IANA time zone name: anything `Intl.DateTimeFormat` accepts. */
export const timezoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (timeZone) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone })
        return true
      } catch {
        return false
      }
    },
    { message: 'unknown time zone' },
  )

export const GeneralSettings = z.strictObject({
  siteName: z.string().min(1).max(60),
  primaryColor: z.string().regex(/^#[0-9a-f]{6}$/i),
  defaultLocale: z.enum(LOCALES),
  timezone: timezoneSchema,
  /** '' means "use the sub2api address". */
  openInSiteUrl: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .or(z.literal('')),
})
export type GeneralSettings = z.infer<typeof GeneralSettings>
export interface GeneralSettingsDto extends GeneralSettings {
  hasLogo: boolean
  /** SUB2API_BASE_URL, read-only. */
  sub2apiBaseUrl: string
}

/** `POST /api/admin/settings/general/check-sub2api`. */
export interface Sub2apiCheckDto {
  ok: boolean
  status: number | null
  latencyMs: number
  error?: string
}

/** Write-only secret: omitted or '' keeps the stored value, null clears it. */
const writeOnlySecret = z.string().max(500).nullable().optional()

export const LimitsSettings = z.strictObject({
  ticketsPerHour: z.number().int().min(1).max(100),
  maxOpenTickets: z.number().int().min(1).max(100),
  repliesPerHour: z.number().int().min(1).max(1000),
  uploadsPerDay: z.number().int().min(1).max(1000),
  turnstile: z.strictObject({
    enabled: z.boolean(),
    siteKey: z.string().max(200),
    secretKey: writeOnlySecret,
  }),
})
export type LimitsSettings = z.infer<typeof LimitsSettings>
export interface LimitsSettingsDto {
  ticketsPerHour: number
  maxOpenTickets: number
  repliesPerHour: number
  uploadsPerDay: number
  turnstile: { enabled: boolean; siteKey: string; secretKeySet: boolean }
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
/** One day's opening hours, or null when closed. `end` may be '24:00'; no wrap past midnight. */
export const BusinessDay = z
  .strictObject({
    start: z.string().regex(HHMM),
    end: z.string().regex(HHMM).or(z.literal('24:00')),
  })
  .refine((d) => d.end > d.start, { message: 'end must be after start', path: ['end'] })
  .nullable()
export type BusinessDay = z.infer<typeof BusinessDay>

const slaTargetSchema = z.strictObject({
  firstResponseMinutes: z.number().int().min(1).max(100_000),
  resolveMinutes: z.number().int().min(1).max(1_000_000),
})

export const SlaSettings = z.strictObject({
  enabled: z.boolean(),
  targets: z.strictObject({
    low: slaTargetSchema,
    normal: slaTargetSchema,
    high: slaTargetSchema,
    urgent: slaTargetSchema,
  }),
  businessHours: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('24x7') }),
    z.strictObject({
      mode: z.literal('custom'),
      /** Index 0 = Monday. At least one day must be open. */
      week: z
        .array(BusinessDay)
        .length(7)
        .refine((w) => w.some((d) => d !== null), { message: 'at least one day must be open' }),
    }),
  ]),
})
export type SlaSettings = z.infer<typeof SlaSettings>

export const AutomationSettings = z.strictObject({
  /** 0 turns the rule off. */
  autoResolveDays: z.number().int().min(0).max(90),
  autoCloseDays: z.number().int().min(0).max(90),
  autoAssign: z.enum(['none', 'round_robin']),
})
export type AutomationSettings = z.infer<typeof AutomationSettings>

export const AGENT_VISIBILITIES = ['all', 'assigned_and_unassigned'] as const
export type AgentVisibility = (typeof AGENT_VISIBILITIES)[number]
export const WorkspaceSettings = z.strictObject({
  agentVisibility: z.enum(AGENT_VISIBILITIES),
})
export type WorkspaceSettings = z.infer<typeof WorkspaceSettings>

export const UserContextSettings = z.strictObject({
  enabled: z.boolean(),
  apiKey: writeOnlySecret,
})
export type UserContextSettings = z.infer<typeof UserContextSettings>
export interface UserContextSettingsDto {
  enabled: boolean
  apiKeySet: boolean
}

/** `GET /api/public/site` (anonymous). */
export interface PublicSiteDto {
  siteName: string
  openInSiteUrl: string
  /** `/api/public/logo?v={first 8 hex of sha256}`, or null without a logo. */
  logoUrl: string | null
  primaryColor: string
  defaultLocale: (typeof LOCALES)[number]
  /** Non-null only while Turnstile is enabled. */
  turnstileSiteKey: string | null
}

/** `POST /api/admin/links/revoke`. */
export interface LinksRevokeDto {
  generation: number
}

// ---------------------------------------------------------------------------------------------
// Tickets: SLA, rating, tags, bulk
// ---------------------------------------------------------------------------------------------

export const SLA_STATES = ['none', 'ok', 'at_risk', 'breached', 'paused', 'met'] as const
export const SlaState = z.enum(SLA_STATES)
export type SlaState = z.infer<typeof SlaState>

export interface TicketSlaDto {
  firstResponseDueAt: number | null
  resolveDueAt: number | null
  pausedAt: number | null
  state: SlaState
}

export interface TicketRatingDto {
  rating: number
  comment: string | null
  at: number
}

export const RatingBody = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(1000).optional(),
})
export type RatingBody = z.infer<typeof RatingBody>

/** Names are checked by the server (trimmed 1–32 code points, at most 10: TAG_INVALID / TOO_MANY_TAGS). */
const tagNames = z.array(z.string().max(200)).max(50)

export const TagsBody = z.object({ tags: tagNames })
export type TagsBody = z.infer<typeof TagsBody>

export interface TagDto {
  id: string
  name: string
}

export const BulkBody = z.object({
  numbers: z.array(z.number().int().positive()).min(1).max(MAX_BULK),
  action: z
    .object({
      assigneeId: z.string().nullable().optional(),
      status: z.enum(TICKET_STATUSES).optional(),
      addTags: tagNames.optional(),
      removeTags: tagNames.optional(),
    })
    .refine((a) => Object.values(a).some((v) => v !== undefined), {
      message: 'at least one action is required',
    }),
})
export type BulkBody = z.infer<typeof BulkBody>

export type BulkItemResult =
  | { number: number; ok: true }
  | { number: number; ok: false; code: string }
export interface BulkResult {
  results: BulkItemResult[]
}

// ---------------------------------------------------------------------------------------------
// Canned replies and presence
// ---------------------------------------------------------------------------------------------

export interface CannedReplyDto {
  id: string
  title: string
  body: string
  shared: boolean
  ownerId: string | null
  updatedAt: number
}

export const CannedBody = z.object({
  title: z.string().trim().min(1).max(100),
  body: z.string().min(1).max(5000),
  shared: z.boolean(),
})
export type CannedBody = z.infer<typeof CannedBody>

export const PRESENCE_MODES = ['viewing', 'replying'] as const
export type PresenceMode = (typeof PRESENCE_MODES)[number]
export const PresenceBody = z.object({ mode: z.enum(PRESENCE_MODES) })
export type PresenceBody = z.infer<typeof PresenceBody>

export interface PresenceDto {
  others: { userId: string; name: string; mode: PresenceMode; since: number }[]
}

// ---------------------------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------------------------

const msQuery = z.coerce.number().int().min(0)

export const AuditQuery = z.object({
  action: z.string().max(100).optional(),
  actorId: z.string().max(100).optional(),
  targetType: z.string().max(100).optional(),
  from: msQuery.optional(),
  to: msQuery.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
})
export type AuditQuery = z.infer<typeof AuditQuery>

export interface AuditDto {
  id: string
  actor: { id: string; name: string } | null
  action: string
  targetType: string
  targetId: string
  data: unknown
  createdAt: number
}

export const STATS_DAYS = [7, 30, 90] as const
export const StatsQuery = z.object({
  days: z
    .enum(['7', '30', '90'])
    .default('30')
    .transform((v) => Number(v) as (typeof STATS_DAYS)[number]),
})
export type StatsQuery = z.infer<typeof StatsQuery>

export interface DurationStats {
  medianMin: number | null
  p90Min: number | null
  count: number
}

export interface StatsDto {
  days: (typeof STATS_DAYS)[number]
  truncated: boolean
  daily: { date: string; created: number; resolved: number }[]
  firstResponse: DurationStats
  resolution: DurationStats
  sla: { firstResponseMetPct: number | null; resolutionMetPct: number | null }
  satisfaction: {
    avg: number | null
    count: number
    distribution: [number, number, number, number, number]
  }
  agents: {
    userId: string
    name: string
    openAssigned: number
    resolved: number
    firstResponseMedianMin: number | null
  }[]
}

// ---------------------------------------------------------------------------------------------
// Requester
// ---------------------------------------------------------------------------------------------

export interface RequesterSummary {
  id: string
  sub2apiUserId: number
  email: string
  username: string
  ticketCount: number
  openCount: number
}

export interface RequesterContextDto {
  fields: { key: string; label: string; value: string }[]
  fetchedAt: number
}
