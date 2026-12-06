import {
  type EmailProvider,
  type EmailSettingsDto,
  type EmailSettingsPut,
  NotificationSettings,
  type SmtpSecure,
} from '@sub2api-ticket/shared'
import { atomic } from '../db/atomic'
import type { Db } from '../db/schema'
import type { AppDeps, MailCapabilities } from '../deps'
import { AppError } from '../errors'
import { openSecret, SecretBoxError, sealSecret } from '../security/secret-box'
import { auditQuery } from './audit'

const EMAIL_KEY = 'email'
const NOTIFICATIONS_KEY = 'email.notifications'

/** As persisted: secrets are sealed (AES-GCM) and never leave this module unsealed except via `getDecryptedEmailConfig`. */
export interface StoredEmailSettings {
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
    passwordSealed: string | null
  } | null
  resendApiKeySealed: string | null
}

export interface ResolvedEmailConfig {
  provider: EmailProvider
  fromName: string
  fromAddress: string
  replyTo: string
  smtp: {
    host: string
    port: number
    secure: SmtpSecure
    username: string
    password: string | null
  } | null
  resendApiKey: string | null
}

const EMPTY: StoredEmailSettings = {
  enabled: false,
  provider: null,
  fromName: '',
  fromAddress: '',
  replyTo: '',
  smtp: null,
  resendApiKeySealed: null,
}

async function readJson(db: Db, key: string): Promise<unknown> {
  const row = await db
    .selectFrom('settings')
    .select('valueJson')
    .where('key', '=', key)
    .executeTakeFirst()
  if (!row) return undefined
  try {
    return JSON.parse(row.valueJson)
  } catch {
    return undefined
  }
}

function writeJsonQuery(db: Db, key: string, value: unknown, now: number) {
  const valueJson = JSON.stringify(value)
  return db
    .insertInto('settings')
    .values({ key, valueJson, updatedAt: now })
    .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson, updatedAt: now }))
    .compile()
}

export async function getEmailSettings(deps: Pick<AppDeps, 'db'>): Promise<StoredEmailSettings> {
  const v = (await readJson(deps.db, EMAIL_KEY)) as Partial<StoredEmailSettings> | undefined
  return v && typeof v === 'object' ? { ...EMPTY, ...v } : { ...EMPTY }
}

export function toEmailSettingsDto(
  s: StoredEmailSettings,
  caps: MailCapabilities,
): EmailSettingsDto {
  return {
    enabled: s.enabled,
    provider: s.provider,
    fromName: s.fromName,
    fromAddress: s.fromAddress,
    replyTo: s.replyTo,
    smtp: s.smtp && {
      host: s.smtp.host,
      port: s.smtp.port,
      secure: s.smtp.secure,
      username: s.smtp.username,
      passwordSet: s.smtp.passwordSealed != null,
    },
    resendApiKeySet: s.resendApiKeySealed != null,
    available: {
      smtpSecure: [...caps.smtpSecure],
      resend: caps.resend,
      cloudflare: caps.cloudflare,
    },
  }
}

/** Keep the stored secret for undefined and '', clear for null, seal anything else. */
async function mergeSecret(
  appSecret: string,
  incoming: string | null | undefined,
  existing: string | null,
): Promise<string | null> {
  if (incoming === null) return null
  if (incoming === undefined || incoming === '') return existing
  return sealSecret(appSecret, incoming)
}

function invalid(message: string): AppError {
  return new AppError(422, 'VALIDATION_FAILED', message)
}

export async function putEmailSettings(
  deps: AppDeps,
  actorId: string,
  body: EmailSettingsPut,
): Promise<EmailSettingsDto> {
  const current = await getEmailSettings(deps)
  const caps = deps.mailCapabilities
  if (body.enabled && !body.provider) throw invalid('Choose a sending method before enabling email')
  if (body.enabled && !body.fromAddress) throw invalid('A from address is required')
  if (body.provider === 'smtp' && !body.smtp) throw invalid('SMTP settings are required')
  if (body.provider === 'cloudflare' && !caps.cloudflare) {
    throw new AppError(
      422,
      'EMAIL_TRANSPORT_UNAVAILABLE',
      'Cloudflare Email is not available on this runtime',
    )
  }
  if (body.smtp && !caps.smtpSecure.includes(body.smtp.secure)) {
    throw new AppError(
      422,
      'EMAIL_TRANSPORT_UNAVAILABLE',
      `SMTP encryption "${body.smtp.secure}" is not available on this runtime`,
    )
  }

  const secret = deps.env.APP_SECRET
  const resendApiKeySealed = await mergeSecret(
    secret,
    body.resendApiKey,
    current.resendApiKeySealed,
  )
  if (body.enabled && body.provider === 'resend' && !resendApiKeySealed) {
    throw invalid('A Resend API key is required')
  }
  const smtp = body.smtp && {
    host: body.smtp.host,
    port: body.smtp.port,
    secure: body.smtp.secure,
    username: body.smtp.username,
    passwordSealed: await mergeSecret(
      secret,
      body.smtp.password,
      current.smtp?.passwordSealed ?? null,
    ),
  }
  const next: StoredEmailSettings = {
    enabled: body.enabled,
    provider: body.provider,
    fromName: body.fromName,
    fromAddress: body.fromAddress,
    replyTo: body.replyTo,
    smtp,
    resendApiKeySealed,
  }
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    writeJsonQuery(deps.db, EMAIL_KEY, next, now),
    auditQuery(
      deps.db,
      {
        actorId,
        action: 'email.settings',
        targetType: 'settings',
        targetId: EMAIL_KEY,
        // Flags only: no ciphertext, no plaintext.
        data: {
          enabled: next.enabled,
          provider: next.provider,
          fromAddress: next.fromAddress,
          replyTo: next.replyTo,
          smtp: smtp && {
            host: smtp.host,
            port: smtp.port,
            secure: smtp.secure,
            username: smtp.username,
          },
          passwordSet: smtp?.passwordSealed != null,
          resendApiKeySet: next.resendApiKeySealed != null,
        },
      },
      now,
    ),
  ])
  return toEmailSettingsDto(next, caps)
}

export async function getNotificationSettings(
  deps: Pick<AppDeps, 'db' | 'env'>,
): Promise<NotificationSettings> {
  const defaults = {
    linksEnabled: true,
    coalesceSeconds: 120,
    siteName: '工单中心',
    openInSiteUrl: deps.env.SUB2API_BASE_URL,
    defaultLocale: 'zh',
  }
  const stored = await readJson(deps.db, NOTIFICATIONS_KEY)
  const merged = { ...defaults, ...(stored && typeof stored === 'object' ? stored : {}) }
  const parsed = NotificationSettings.safeParse(merged)
  return parsed.success ? parsed.data : NotificationSettings.parse(defaults)
}

export async function putNotificationSettings(
  deps: AppDeps,
  actorId: string,
  body: NotificationSettings,
): Promise<NotificationSettings> {
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    writeJsonQuery(deps.db, NOTIFICATIONS_KEY, body, now),
    auditQuery(
      deps.db,
      {
        actorId,
        action: 'email.notifications',
        targetType: 'settings',
        targetId: NOTIFICATIONS_KEY,
        data: body,
      },
      now,
    ),
  ])
  return body
}

/** For the sender: null when email is disabled or the configuration is incomplete or unreadable. */
export async function getDecryptedEmailConfig(deps: AppDeps): Promise<ResolvedEmailConfig | null> {
  const s = await getEmailSettings(deps)
  if (!s.enabled || !s.provider || !s.fromAddress) return null
  const secret = deps.env.APP_SECRET
  try {
    if (s.provider === 'smtp') {
      if (!s.smtp) return null
      return {
        provider: 'smtp',
        fromName: s.fromName,
        fromAddress: s.fromAddress,
        replyTo: s.replyTo,
        smtp: {
          host: s.smtp.host,
          port: s.smtp.port,
          secure: s.smtp.secure,
          username: s.smtp.username,
          password: s.smtp.passwordSealed ? await openSecret(secret, s.smtp.passwordSealed) : null,
        },
        resendApiKey: null,
      }
    }
    if (s.provider === 'resend') {
      if (!s.resendApiKeySealed) return null
      return {
        provider: 'resend',
        fromName: s.fromName,
        fromAddress: s.fromAddress,
        replyTo: s.replyTo,
        smtp: null,
        resendApiKey: await openSecret(secret, s.resendApiKeySealed),
      }
    }
    return {
      provider: 'cloudflare',
      fromName: s.fromName,
      fromAddress: s.fromAddress,
      replyTo: s.replyTo,
      smtp: null,
      resendApiKey: null,
    }
  } catch (err) {
    if (err instanceof SecretBoxError) {
      deps.logger.error('email secret cannot be opened (APP_SECRET changed?)')
      return null
    }
    throw err
  }
}
