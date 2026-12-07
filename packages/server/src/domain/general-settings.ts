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
import { GENERAL_KEY, NOTIFICATIONS_KEY, parseNotificationSettings } from './email-settings'
import { mergeFields, readSettingsJson, settingWriteQuery } from './settings'

/** As stored under `general`: the settings plus the logo as a `data:` URL. */
export type StoredGeneral = GeneralSettings & { logo: string | null }

const DEFAULT_PRIMARY_COLOR = '#2563eb'
export const DEFAULT_TIMEZONE = 'UTC'

const LogoDataUrl = z
  .string()
  .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/)
  .nullable()
const storedShape = { ...GeneralSettings.shape, logo: LogoDataUrl }

/**
 * Stored value, field by field over the defaults. Unset fields fall back to the P3 notification
 * settings (site name, open-in-site address, default locale), so an upgrade changes nothing
 * until the admin saves this page. One query.
 */
export async function getGeneralSettings(
  deps: Pick<AppDeps, 'db' | 'env'>,
): Promise<StoredGeneral> {
  const rows = await readSettingsJson(deps.db, [GENERAL_KEY, NOTIFICATIONS_KEY])
  const notif = parseNotificationSettings(rows.get(NOTIFICATIONS_KEY), deps.env)
  const siteName = GeneralSettings.shape.siteName.safeParse(notif.siteName)
  const openInSiteUrl = GeneralSettings.shape.openInSiteUrl.safeParse(notif.openInSiteUrl)
  const defaults: StoredGeneral = {
    siteName: siteName.success ? siteName.data : notif.siteName.slice(0, 60),
    primaryColor: DEFAULT_PRIMARY_COLOR,
    defaultLocale: notif.defaultLocale,
    timezone: DEFAULT_TIMEZONE,
    openInSiteUrl: openInSiteUrl.success ? openInSiteUrl.data : '',
    logo: null,
  }
  return mergeFields(storedShape, defaults, rows.get(GENERAL_KEY))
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
  next: StoredGeneral,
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
  return toGeneralDto(next, deps.env)
}

/** Saves the complete settings; the stored logo is kept. */
export async function putGeneralSettings(
  deps: AppDeps,
  actorId: string,
  v: GeneralSettings,
): Promise<GeneralSettingsDto> {
  const { logo } = await getGeneralSettings(deps)
  return write(deps, actorId, { ...v, logo })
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
  const current = await getGeneralSettings(deps)
  return write(deps, actorId, { ...current, logo: `data:${detected};base64,${toBase64(bytes)}` })
}

export async function deleteLogo(deps: AppDeps, actorId: string): Promise<GeneralSettingsDto> {
  const current = await getGeneralSettings(deps)
  return write(deps, actorId, { ...current, logo: null })
}

export interface LogoImage {
  mime: LogoMime
  bytes: Uint8Array
  /** Hex SHA-256 of the bytes: the ETag, and (first 8) the `v` cache buster. */
  hash: string
}

/** Decodes a stored logo `data:` URL (already validated by `getGeneralSettings`). */
export async function decodeLogo(dataUrl: string): Promise<LogoImage> {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,(.*)$/.exec(dataUrl) as RegExpExecArray
  const bin = atob(m[2] as string)
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hash = Array.from(digest, (x) => x.toString(16).padStart(2, '0')).join('')
  return { mime: m[1] as LogoMime, bytes, hash }
}
