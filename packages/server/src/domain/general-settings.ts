import {
  GeneralSettings,
  type GeneralSettingsDto,
  LOGO_MAX_BYTES,
  type LogoMime,
} from '@sub2api-ticket/shared'
import { z } from 'zod'
import { atomic } from '../db/atomic'
import type { AppDeps } from '../deps'
import type { Env } from '../env'
import { AppError } from '../errors'
import { auditQuery } from './audit'
import { parseNotificationSettings } from './email-settings'
import { mergeFields, readSettingsJson, settingWriteQuery } from './settings'
import { GENERAL_KEY, NOTIFICATIONS_KEY } from './settings-keys'

/**
 * As stored under `general`: the settings plus the logo as a `data:` URL and the hex SHA-256 of
 * its bytes (computed once when the logo is saved: the ETag and the `?v=` cache buster).
 */
export type StoredGeneral = GeneralSettings & { logo: string | null; logoHash: string | null }

const DEFAULT_PRIMARY_COLOR = '#2563eb'
export const DEFAULT_TIMEZONE = 'UTC'

const LogoDataUrl = z
  .string()
  .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/)
  .nullable()
const LogoHash = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .nullable()
const storedShape = { ...GeneralSettings.shape, logo: LogoDataUrl, logoHash: LogoHash }

/**
 * Stored value from rows read with `readSettingsJson` (GENERAL_KEY and NOTIFICATIONS_KEY), field
 * by field over the defaults. Unset fields fall back to the P3 notification settings (site name,
 * open-in-site address, default locale), so an upgrade changes nothing until the admin saves
 * this page. The open-in-site address defaults to '' ("the sub2api address") unless the P3 row
 * holds an explicit address other than SUB2API_BASE_URL, so saving `general` (even just a logo)
 * never freezes today's SUB2API_BASE_URL into it.
 */
export function generalSettingsFrom(
  rows: Map<string, unknown>,
  env: Pick<Env, 'SUB2API_BASE_URL'>,
): StoredGeneral {
  const notif = parseNotificationSettings(rows.get(NOTIFICATIONS_KEY), env)
  const siteName = GeneralSettings.shape.siteName.safeParse(notif.siteName)
  const openInSiteUrl = GeneralSettings.shape.openInSiteUrl.safeParse(notif.openInSiteUrl)
  const defaults: StoredGeneral = {
    siteName: siteName.success ? siteName.data : notif.siteName.slice(0, 60),
    primaryColor: DEFAULT_PRIMARY_COLOR,
    defaultLocale: notif.defaultLocale,
    timezone: DEFAULT_TIMEZONE,
    openInSiteUrl:
      openInSiteUrl.success && openInSiteUrl.data !== env.SUB2API_BASE_URL
        ? openInSiteUrl.data
        : '',
    logo: null,
    logoHash: null,
  }
  return mergeFields(storedShape, defaults, rows.get(GENERAL_KEY))
}

/** See `generalSettingsFrom`. One query. */
export async function getGeneralSettings(
  deps: Pick<AppDeps, 'db' | 'env'>,
): Promise<StoredGeneral> {
  return generalSettingsFrom(
    await readSettingsJson(deps.db, [GENERAL_KEY, NOTIFICATIONS_KEY]),
    deps.env,
  )
}

/**
 * Only the fields actually stored under `general` (each valid one), without defaults. A logo
 * save writes these plus the logo, so fields never saved on this page keep following the P3
 * notification settings. One query.
 */
async function getStoredGeneralFields(deps: Pick<AppDeps, 'db'>): Promise<Partial<StoredGeneral>> {
  const stored = (await readSettingsJson(deps.db, [GENERAL_KEY])).get(GENERAL_KEY)
  const out: Record<string, unknown> = {}
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return out
  for (const [k, schema] of Object.entries(storedShape)) {
    const v = (stored as Record<string, unknown>)[k]
    if (v !== undefined && schema.safeParse(v).success) out[k] = v
  }
  return out as Partial<StoredGeneral>
}

/** `openInSiteUrl` as used by links and the public site: '' means the sub2api address. */
export function effectiveOpenInSiteUrl(
  g: GeneralSettings,
  env: Pick<Env, 'SUB2API_BASE_URL'>,
): string {
  return g.openInSiteUrl || env.SUB2API_BASE_URL
}

export function toGeneralDto(
  g: StoredGeneral,
  env: Pick<Env, 'SUB2API_BASE_URL'>,
): GeneralSettingsDto {
  return {
    siteName: g.siteName,
    primaryColor: g.primaryColor,
    defaultLocale: g.defaultLocale,
    timezone: g.timezone,
    openInSiteUrl: g.openInSiteUrl,
    hasLogo: g.logo !== null,
    sub2apiBaseUrl: env.SUB2API_BASE_URL,
  }
}

async function write(
  deps: AppDeps,
  actorId: string,
  next: Partial<StoredGeneral>,
): Promise<GeneralSettingsDto> {
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    settingWriteQuery(deps.db, GENERAL_KEY, next, now),
    auditQuery(
      deps.db,
      {
        actorId,
        action: 'settings.update',
        targetType: 'settings',
        targetId: GENERAL_KEY,
        data: { key: GENERAL_KEY },
      },
      now,
    ),
  ])
  return toGeneralDto(await getGeneralSettings(deps), deps.env)
}

/** Saves the complete settings; the stored logo (and its hash) is kept. */
export async function putGeneralSettings(
  deps: AppDeps,
  actorId: string,
  v: GeneralSettings,
): Promise<GeneralSettingsDto> {
  const { logo = null, logoHash = null } = await getStoredGeneralFields(deps)
  return write(deps, actorId, { ...v, logo, logoHash })
}

/** The image type the bytes start with: PNG `89 50 4E 47`, JPEG `FF D8 FF`, WebP `RIFF....WEBP`. */
function sniffLogo(b: Uint8Array): LogoMime | null {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x)
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0))
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png'
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (at(0, ...ascii('RIFF')) && at(8, ...ascii('WEBP'))) return 'image/webp'
  return null
}

const logoInvalid = () =>
  new AppError(
    422,
    'LOGO_INVALID',
    `The logo must be a PNG, JPEG or WebP image of at most ${LOGO_MAX_BYTES / 1024} KB`,
  )

function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(s)
}

/**
 * Replaces the logo. `mime` is the request's Content-Type (parameters ignored); it must be one
 * of the accepted types and match the bytes' magic number, so SVG (script-capable) never gets in.
 */
export async function putLogo(
  deps: AppDeps,
  actorId: string,
  bytes: Uint8Array,
  mime: string,
): Promise<GeneralSettingsDto> {
  const declared = mime.split(';')[0]?.trim().toLowerCase()
  if (bytes.byteLength === 0 || bytes.byteLength > LOGO_MAX_BYTES) throw logoInvalid()
  const detected = sniffLogo(bytes)
  if (!detected || detected !== declared) throw logoInvalid()
  const current = await getStoredGeneralFields(deps)
  return write(deps, actorId, {
    ...current,
    logo: `data:${detected};base64,${toBase64(bytes)}`,
    logoHash: await sha256Hex(bytes),
  })
}

export async function deleteLogo(deps: AppDeps, actorId: string): Promise<GeneralSettingsDto> {
  const current = await getStoredGeneralFields(deps)
  return write(deps, actorId, { ...current, logo: null, logoHash: null })
}

export interface LogoImage {
  mime: LogoMime
  bytes: Uint8Array
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join('')
}

/** Decodes a stored logo `data:` URL (already validated by `getGeneralSettings`). */
export function decodeLogo(dataUrl: string): LogoImage {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,(.*)$/.exec(dataUrl) as RegExpExecArray
  const bin = atob(m[2] as string)
  return { mime: m[1] as LogoMime, bytes: Uint8Array.from(bin, (c) => c.charCodeAt(0)) }
}

/**
 * The logo's hash: the one stored with it, or (a logo saved before hashes were stored)
 * computed from the bytes.
 */
export async function logoHashOf(
  g: Pick<StoredGeneral, 'logo' | 'logoHash'>,
): Promise<string | null> {
  if (!g.logo) return null
  return g.logoHash ?? sha256Hex(decodeLogo(g.logo).bytes)
}
