import { LimitsSettings, type LimitsSettingsDto } from '@sub2api-ticket/shared'
import { z } from 'zod'
import { atomic } from '../db/atomic'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { openSecret, SecretBoxError } from '../security/secret-box'
import { auditQuery } from './audit'
import { mergeSecret } from './email-settings'
import { mergeFields, readSettingsJson, settingWriteQuery } from './settings'
import { LIMITS_KEY as KEY } from './settings-keys'

export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const SITEVERIFY_TIMEOUT_MS = 5_000

/** As stored: the Turnstile secret is sealed (P3 secret box). */
interface StoredLimits {
  ticketsPerHour: number
  maxOpenTickets: number
  repliesPerHour: number
  uploadsPerDay: number
  turnstile: { enabled: boolean; siteKey: string; secretKeySealed: string | null }
}

/** The P1–P3 constants. */
const DEFAULTS: StoredLimits = {
  ticketsPerHour: 5,
  maxOpenTickets: 10,
  repliesPerHour: 60,
  uploadsPerDay: 300,
  turnstile: { enabled: false, siteKey: '', secretKeySealed: null },
}

const storedTurnstile = z.object({
  enabled: z.boolean(),
  siteKey: LimitsSettings.shape.turnstile.shape.siteKey,
  secretKeySealed: z.string().nullable(),
})
const storedShape = { ...LimitsSettings.shape, turnstile: storedTurnstile }

const parseStored = (stored: unknown): StoredLimits => mergeFields(storedShape, DEFAULTS, stored)

async function readStored(deps: Pick<AppDeps, 'db'>): Promise<StoredLimits> {
  const rows = await readSettingsJson(deps.db, [KEY])
  return parseStored(rows.get(KEY))
}

/**
 * The Turnstile site key for anonymous pages (null while Turnstile is off), from the raw stored
 * `limits` value: nothing is decrypted.
 */
export function publicTurnstileSiteKey(stored: unknown): string | null {
  const { turnstile } = parseStored(stored)
  return turnstile.enabled ? turnstile.siteKey : null
}

/**
 * Effective limits with the Turnstile secret opened (server-side only; never send it out).
 * Falls back to defaults field by field. A secret that cannot be opened (APP_SECRET changed)
 * reads as null. One query.
 */
export async function getLimits(deps: Pick<AppDeps, 'db' | 'env'>): Promise<LimitsSettings> {
  const s = await readStored(deps)
  let secretKey: string | null = null
  if (s.turnstile.secretKeySealed) {
    try {
      secretKey = await openSecret(deps.env.APP_SECRET, s.turnstile.secretKeySealed)
    } catch (err) {
      if (!(err instanceof SecretBoxError)) throw err
    }
  }
  const { secretKeySealed: _, ...turnstile } = s.turnstile
  return { ...s, turnstile: { ...turnstile, secretKey } }
}

/** Only whether a secret is stored leaves the server (sealed presence, as P3 `passwordSet`). */
function storedToDto(s: StoredLimits): LimitsSettingsDto {
  return {
    ticketsPerHour: s.ticketsPerHour,
    maxOpenTickets: s.maxOpenTickets,
    repliesPerHour: s.repliesPerHour,
    uploadsPerDay: s.uploadsPerDay,
    turnstile: {
      enabled: s.turnstile.enabled,
      siteKey: s.turnstile.siteKey,
      secretKeySet: s.turnstile.secretKeySealed != null,
    },
  }
}

export async function getLimitsDto(deps: Pick<AppDeps, 'db'>): Promise<LimitsSettingsDto> {
  return storedToDto(await readStored(deps))
}

/**
 * Saves the complete limits. `turnstile.secretKey`: omitted or '' keeps, null clears, else seals.
 * Enabling Turnstile needs both keys (422 TURNSTILE_INCOMPLETE).
 */
export async function putLimits(
  deps: AppDeps,
  actorId: string,
  body: LimitsSettings,
): Promise<LimitsSettingsDto> {
  const current = await readStored(deps)
  const secretKeySealed = await mergeSecret(
    deps.env.APP_SECRET,
    body.turnstile.secretKey,
    current.turnstile.secretKeySealed,
  )
  if (body.turnstile.enabled && (!body.turnstile.siteKey || secretKeySealed == null)) {
    throw new AppError(
      422,
      'TURNSTILE_INCOMPLETE',
      'Turnstile needs both a site key and a secret key before it can be enabled',
    )
  }
  const next: StoredLimits = {
    ticketsPerHour: body.ticketsPerHour,
    maxOpenTickets: body.maxOpenTickets,
    repliesPerHour: body.repliesPerHour,
    uploadsPerDay: body.uploadsPerDay,
    turnstile: {
      enabled: body.turnstile.enabled,
      siteKey: body.turnstile.siteKey,
      secretKeySealed,
    },
  }
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    settingWriteQuery(deps.db, KEY, next, now),
    auditQuery(
      deps.db,
      {
        actorId,
        action: 'settings.update',
        targetType: 'settings',
        targetId: KEY,
        data: { key: KEY },
      },
      now,
    ),
  ])
  return storedToDto(next)
}

const turnstileFailed = () =>
  new AppError(400, 'TURNSTILE_FAILED', 'Human verification failed, please try again')
const turnstileUnavailable = () =>
  new AppError(503, 'TURNSTILE_UNAVAILABLE', 'Human verification is unavailable, please try later')

/**
 * Checks a Turnstile token with Cloudflare siteverify when Turnstile is enabled (no-op when it
 * is off). Fails closed: a missing or rejected token is 400 TURNSTILE_FAILED; a network error,
 * timeout (5 s), non-2xx, unreadable answer or unusable stored secret is 503
 * TURNSTILE_UNAVAILABLE. Pass `limits` when the caller has already read them.
 */
export async function verifyTurnstile(
  deps: Pick<AppDeps, 'db' | 'env' | 'fetch' | 'logger'>,
  token: string | undefined,
  remoteIp: string | null,
  limits?: LimitsSettings,
): Promise<void> {
  const { turnstile } = limits ?? (await getLimits(deps))
  if (!turnstile.enabled) return
  if (!token) throw turnstileFailed()
  if (!turnstile.secretKey) {
    deps.logger.error('turnstile is enabled but its secret cannot be read (APP_SECRET changed?)')
    throw turnstileUnavailable()
  }
  const form = new URLSearchParams({ secret: turnstile.secretKey, response: token })
  if (remoteIp) form.set('remoteip', remoteIp)
  let outcome: unknown
  try {
    const res = await deps.fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
    })
    if (!res.ok) {
      deps.logger.warn('turnstile siteverify failed', { status: res.status })
      throw turnstileUnavailable()
    }
    outcome = await res.json()
  } catch (err) {
    if (err instanceof AppError) throw err
    deps.logger.warn('turnstile siteverify unreachable', {
      error: err instanceof Error ? err.name : 'unknown',
    })
    throw turnstileUnavailable()
  }
  if ((outcome as { success?: unknown } | null)?.success !== true) throw turnstileFailed()
}
