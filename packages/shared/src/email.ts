import { z } from 'zod'

export const NOTIFICATION_KINDS = [
  'ticket_created', // -> assignee; unassigned -> staff with newTicket enabled
  'user_replied', // -> assignee (userReply); unassigned -> staff with newTicket enabled
  'agent_replied', // -> requester (replies)
  'info_requested', // -> requester (replies): agent replied and set waiting_user
  'ticket_resolved', // -> requester (always sent)
  'ticket_assigned', // -> new assignee (assigned)
  'sla_warning', // -> assignee (slaWarning); unassigned -> staff with newTicket and slaWarning
] as const
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]
export const TEMPLATE_KINDS = [...NOTIFICATION_KINDS, 'digest', 'test'] as const
export type TemplateKind = (typeof TEMPLATE_KINDS)[number]
export const LOCALES = ['zh', 'en'] as const
export type Locale = (typeof LOCALES)[number]

export const SMTP_SECURE = ['tls', 'starttls', 'none'] as const
export type SmtpSecure = (typeof SMTP_SECURE)[number]
export const EMAIL_PROVIDERS = ['smtp', 'resend', 'cloudflare'] as const
export type EmailProvider = (typeof EMAIL_PROVIDERS)[number]

export const SmtpConfig = z.object({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  secure: z.enum(SMTP_SECURE),
  username: z.string().max(320).default(''),
  /** Write-only: undefined or '' keeps the stored value, null clears it. */
  password: z.string().max(1024).nullable().optional(),
})
export const EmailSettingsPut = z.strictObject({
  enabled: z.boolean(),
  provider: z.enum(EMAIL_PROVIDERS).nullable(),
  fromName: z.string().max(100),
  fromAddress: z.email().or(z.literal('')),
  replyTo: z.email().or(z.literal('')),
  smtp: SmtpConfig.nullable(),
  /** Write-only, same semantics as `smtp.password`. */
  resendApiKey: z.string().max(200).nullable().optional(),
})
export type EmailSettingsPut = z.infer<typeof EmailSettingsPut>

export interface EmailSettingsDto {
  enabled: boolean
  provider: EmailProvider | null
  fromName: string
  fromAddress: string
  replyTo: string
  smtp: {
    host: string
    port: number
    secure: SmtpSecure
    username: string
    passwordSet: boolean
  } | null
  resendApiKeySet: boolean
  /** Decided by the runtime. `blockedPorts`: SMTP ports it cannot connect to (Workers: 25). */
  available: {
    smtpSecure: SmtpSecure[]
    resend: boolean
    cloudflare: boolean
    blockedPorts: number[]
  }
}

export const NotificationSettings = z.strictObject({
  linksEnabled: z.boolean(),
  coalesceSeconds: z.number().int().min(0).max(600),
  siteName: z.string().min(1).max(100),
  /** Target of the "open in site" button, and of mail links when deep links are disabled. */
  openInSiteUrl: z.url({ protocol: /^https?$/ }),
  defaultLocale: z.enum(LOCALES),
})
export type NotificationSettings = z.infer<typeof NotificationSettings>

export interface TemplateDto {
  kind: TemplateKind
  locale: Locale
  subject: string
  body: string
  isDefault: boolean
  variables: string[]
}
export const TemplatePut = z.strictObject({
  subject: z.string().min(1).max(300),
  body: z.string().min(1).max(20000),
})
export type TemplatePut = z.infer<typeof TemplatePut>
export interface TemplatePreviewDto {
  subject: string
  html: string
  text: string
}

export const OUTBOX_STATUSES = ['pending', 'sending', 'sent', 'failed'] as const
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number]
export interface OutboxDto {
  id: string
  toEmail: string
  subject: string
  kind: TemplateKind
  ticketNumber: number | null
  status: OutboxStatus
  attempts: number
  lastError: string | null
  nextAttemptAt: number | null
  createdAt: number
  sentAt: number | null
}

/** `POST /api/admin/email/outbox/resend-failed`: how many failed mails were queued again. */
export interface ResendFailedDto {
  count: number
}

export interface StaffPrefsDto {
  newTicket: boolean
  assigned: boolean
  userReply: boolean
  /** Replies on tickets the staff member filed themselves. */
  replies: boolean
  slaWarning: boolean
}
export interface RequesterPrefsDto {
  replies: boolean
}
/** The switches an unsubscribe link can turn off (the `{pref}` segment of the token). */
export const UNSUBSCRIBE_PREFS = [
  'replies',
  'newTicket',
  'assigned',
  'userReply',
  'slaWarning',
] as const satisfies readonly (keyof StaffPrefsDto)[]
export type UnsubscribePref = (typeof UNSUBSCRIBE_PREFS)[number]
/** `POST /api/unsubscribe`: the switch that was turned off. */
export interface UnsubscribeDto {
  ok: true
  kind: UnsubscribePref
}
export const LinkExchangeBody = z.strictObject({
  number: z.number().int().positive(),
  k: z.string().min(10).max(300),
})
export type LinkExchangeBody = z.infer<typeof LinkExchangeBody>

export const TestEmailBody = z.strictObject({ to: z.email() })
