import {
  type EmailProvider,
  type EmailSettingsDto,
  type EmailSettingsPut,
  GeneralSettings,
  NotificationSettings,
  type SmtpSecure,
} from '@sub2api-ticket/shared'
import { atomic } from '../db/atomic'
import type { Db } from '../db/schema'
import type { AppDeps, MailCapabilities } from '../deps'
import type { Env } from '../env'
import { AppError } from '../errors'
import { shouldLog } from '../logging/logger'
import { openSecret, SecretBoxError, sealSecret } from '../security/secret-box'
import { auditQuery } from './audit'
import { readSettingsJson } from './settings'
// `general` is owned by general-settings.ts; read here only for the P3 compatibility overlay.
import { EMAIL_KEY, GENERAL_KEY, NOTIFICATIONS_KEY } from './settings-keys'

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
      blockedPorts: [...caps.blockedPorts],
    },
  }
}

/** Keep the stored secret for undefined and '', clear for null, seal anything else. */
export async function mergeSecret(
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
  if (body.smtp && caps.blockedPorts.includes(body.smtp.port)) {
    throw new AppError(
      422,
      'EMAIL_TRANSPORT_UNAVAILABLE',
      `SMTP port ${body.smtp.port} is blocked on this runtime; use 465 (TLS) or 587 (STARTTLS)`,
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
  // R16: the stored password only ever goes to the host and user it was entered for. Pointing the
  // settings at another host (or user) without typing a password clears it, so a write-only
  // secret cannot be sent somewhere else.
  const sameAccount =
    !!current.smtp &&
    !!body.smtp &&
    current.smtp.host.toLowerCase() === body.smtp.host.toLowerCase() &&
    current.smtp.username === body.smtp.username
  const smtp = body.smtp && {
    host: body.smtp.host,
    port: body.smtp.port,
    secure: body.smtp.secure,
    username: body.smtp.username,
    passwordSealed: await mergeSecret(
      secret,
      body.smtp.password,
      sameAccount ? (current.smtp?.passwordSealed ?? null) : null,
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

/** Stored notification settings (raw JSON) merged over the defaults; P3 semantics, no overlay. */
export function parseNotificationSettings(
  stored: unknown,
  env: Pick<Env, 'SUB2API_BASE_URL'>,
): NotificationSettings {
  const defaults = {
    linksEnabled: true,
    coalesceSeconds: 120,
    siteName: '工单中心',
    openInSiteUrl: env.SUB2API_BASE_URL,
    defaultLocale: 'zh',
  }
  const merged = { ...defaults, ...(stored && typeof stored === 'object' ? stored : {}) }
  const parsed = NotificationSettings.safeParse(merged)
  return parsed.success ? parsed.data : NotificationSettings.parse(defaults)
}

/**
 * Since P4 the site name and the open-in-site address belong to `general`: once set there they
 * replace the values stored here (which stay only as the fallback for an unset `general`).
 * `general.openInSiteUrl = ''` means the sub2api address.
 */
function withGeneral(
  n: NotificationSettings,
  general: unknown,
  env: Pick<Env, 'SUB2API_BASE_URL'>,
): NotificationSettings {
  if (!general || typeof general !== 'object') return n
  const g = general as Record<string, unknown>
  const siteName = GeneralSettings.shape.siteName.safeParse(g.siteName)
  const url = GeneralSettings.shape.openInSiteUrl.safeParse(g.openInSiteUrl)
  return {
    ...n,
    ...(siteName.success ? { siteName: siteName.data } : {}),
    ...(url.success ? { openInSiteUrl: url.data || env.SUB2API_BASE_URL } : {}),
  }
}

/**
 * Effective settings from rows read with `readSettingsJson` (which must include
 * NOTIFICATIONS_KEY and GENERAL_KEY), for callers that combine more keys into the same query.
 */
export function notificationSettingsFrom(
  rows: Map<string, unknown>,
  env: Pick<Env, 'SUB2API_BASE_URL'>,
): NotificationSettings {
  return withGeneral(
    parseNotificationSettings(rows.get(NOTIFICATIONS_KEY), env),
    rows.get(GENERAL_KEY),
    env,
  )
}

/**
 * Effective settings: stored notification settings with the `general` overlay (one query). The
 * `general` row carries the logo (up to ~137 KB of JSON): hot paths that need only `linksEnabled`
 * or `defaultLocale` use `getLinkAccess` (links.ts) or `getStoredNotificationSettings`.
 */
export async function getNotificationSettings(
  deps: Pick<AppDeps, 'db' | 'env'>,
): Promise<NotificationSettings> {
  return notificationSettingsFrom(
    await readSettingsJson(deps.db, [NOTIFICATIONS_KEY, GENERAL_KEY]),
    deps.env,
  )
}

/** Stored notification settings without the `general` overlay: the small row only (one query).
 *  Right for `linksEnabled`, `coalesceSeconds` and `defaultLocale`, which `general` never overrides. */
export async function getStoredNotificationSettings(
  deps: Pick<AppDeps, 'db' | 'env'>,
): Promise<NotificationSettings> {
  const rows = await readSettingsJson(deps.db, [NOTIFICATIONS_KEY])
  return parseNotificationSettings(rows.get(NOTIFICATIONS_KEY), deps.env)
}

/** Stores the body as sent; the response shows the effective values (see `withGeneral`). */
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
  const rows = await readSettingsJson(deps.db, [GENERAL_KEY])
  return withGeneral(body, rows.get(GENERAL_KEY), deps.env)
}

/**
 * What the sender can do with the stored settings:
 * - `disabled`: off, or no sending method chosen (mail just waits, nothing is wrong);
 * - `unusable`: switched on but cannot be used: incomplete, or a stored secret cannot be opened
 *   (APP_SECRET changed). Delivery pauses and health reports `failing` (ruling R15);
 * - `ok`: the decrypted config.
 */
export type EmailConfigState =
  | { state: 'disabled' }
  | { state: 'unusable'; reason: string }
  | { state: 'ok'; config: ResolvedEmailConfig }

const SECRET_UNREADABLE = 'email secret cannot be opened (APP_SECRET changed?)'
const INCOMPLETE = 'email settings are incomplete'

/** Switched on with a sending method: the same rule as the event planner and /healthz. */
export function emailSwitchedOn(s: Pick<StoredEmailSettings, 'enabled' | 'provider'>): boolean {
  // Stored JSON is not validated on read: a hand-edited "" counts as no method.
  const provider: unknown = s.provider
  return s.enabled === true && typeof provider === 'string' && provider !== ''
}

/** The sealed secret the chosen provider needs, or a reason it is missing. */
function requiredSecret(s: StoredEmailSettings): { sealed: string | null } | { missing: true } {
  if (!s.fromAddress) return { missing: true }
  if (s.provider === 'smtp') return s.smtp ? { sealed: s.smtp.passwordSealed } : { missing: true }
  if (s.provider === 'resend') {
    return s.resendApiKeySealed ? { sealed: s.resendApiKeySealed } : { missing: true }
  }
  return { sealed: null }
}

export async function resolveEmailConfig(deps: AppDeps): Promise<EmailConfigState> {
  const s = await getEmailSettings(deps)
  if (!emailSwitchedOn(s)) return { state: 'disabled' }
  const need = requiredSecret(s)
  if ('missing' in need) return { state: 'unusable', reason: INCOMPLETE }
  const secret = deps.env.APP_SECRET
  let opened: string | null
  try {
    opened = need.sealed ? await openSecret(secret, need.sealed) : null
  } catch (err) {
    if (err instanceof SecretBoxError) {
      // Checked on every delivery run (each minute): one line an hour is enough.
      if (shouldLog(deps.logger, 'email-secret-unreadable', deps.now())) {
        deps.logger.error(SECRET_UNREADABLE)
      }
      return { state: 'unusable', reason: SECRET_UNREADABLE }
    }
    throw err
  }
  const base = { fromName: s.fromName, fromAddress: s.fromAddress, replyTo: s.replyTo }
  if (s.provider === 'smtp' && s.smtp) {
    const { host, port, secure, username } = s.smtp
    return {
      state: 'ok',
      config: {
        provider: 'smtp',
        ...base,
        smtp: { host, port, secure, username, password: opened },
        resendApiKey: null,
      },
    }
  }
  if (s.provider === 'resend') {
    return {
      state: 'ok',
      config: { provider: 'resend', ...base, smtp: null, resendApiKey: opened },
    }
  }
  return {
    state: 'ok',
    config: { provider: 'cloudflare', ...base, smtp: null, resendApiKey: null },
  }
}

/** For the sender: null when email is disabled or the configuration is incomplete or unreadable. */
export async function getDecryptedEmailConfig(deps: AppDeps): Promise<ResolvedEmailConfig | null> {
  const r = await resolveEmailConfig(deps)
  return r.state === 'ok' ? r.config : null
}

/** Whether a sealed secret opens with this APP_SECRET; answers are cached per (secret, value), so
 *  a health probe does not decrypt every time. */
const openable = new Map<string, Promise<boolean>>()
const OPENABLE_CACHE_MAX = 64

/**
 * Cheap check for /healthz: why the stored settings (already read by the caller) cannot be used,
 * or null when they can (or email is off). Same rules as `resolveEmailConfig`, without logging.
 */
export async function emailConfigProblem(
  appSecret: string,
  s: StoredEmailSettings,
): Promise<string | null> {
  if (!emailSwitchedOn(s)) return null
  const need = requiredSecret(s)
  if ('missing' in need) return INCOMPLETE
  if (!need.sealed) return null
  const key = `${appSecret}\u0000${need.sealed}`
  let ok = openable.get(key)
  if (!ok) {
    if (openable.size >= OPENABLE_CACHE_MAX) openable.clear()
    ok = openSecret(appSecret, need.sealed).then(
      () => true,
      () => false,
    )
    openable.set(key, ok)
  }
  return (await ok) ? null : SECRET_UNREADABLE
}
