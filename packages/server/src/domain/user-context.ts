import {
  type Locale,
  type RequesterContextDto,
  UserContextSettings,
  type UserContextSettingsDto,
} from '@sub2api-ticket/shared'
import { z } from 'zod'
import { atomic } from '../db/atomic'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import {
  fetchAdminGroupNames,
  fetchAdminUsageWeek,
  fetchAdminUser,
  Sub2apiUnavailableError,
} from '../integrations/sub2api'
import { openSecret, SecretBoxError } from '../security/secret-box'
import { auditQuery } from './audit'
import { mergeSecret } from './email-settings'
import { mergeFields, readSettingsJson, settingWriteQuery } from './settings'
import { findVisible, type Viewer } from './tickets'

const KEY = 'user_context'

/** As stored: the sub2api admin API key is sealed (P3 secret box) and never leaves the server. */
interface StoredUserContext {
  enabled: boolean
  apiKeySealed: string | null
}

const DEFAULTS: StoredUserContext = { enabled: false, apiKeySealed: null }
const storedShape = {
  enabled: UserContextSettings.shape.enabled,
  apiKeySealed: z.string().nullable(),
}

async function readStored(deps: Pick<AppDeps, 'db'>): Promise<StoredUserContext> {
  const rows = await readSettingsJson(deps.db, [KEY])
  return mergeFields(storedShape, DEFAULTS, rows.get(KEY))
}

const toDto = (s: StoredUserContext): UserContextSettingsDto => ({
  enabled: s.enabled,
  apiKeySet: s.apiKeySealed != null,
})

export async function getUserContextSettings(
  deps: Pick<AppDeps, 'db'>,
): Promise<UserContextSettingsDto> {
  return toDto(await readStored(deps))
}

/** `apiKey`: omitted or '' keeps the stored key, null clears it, anything else is sealed. */
export async function putUserContextSettings(
  deps: AppDeps,
  actorId: string,
  body: UserContextSettings,
): Promise<UserContextSettingsDto> {
  const current = await readStored(deps)
  const next: StoredUserContext = {
    enabled: body.enabled,
    apiKeySealed: await mergeSecret(deps.env.APP_SECRET, body.apiKey, current.apiKeySealed),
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
  return toDto(next)
}

const disabled = () =>
  new AppError(409, 'USER_CONTEXT_DISABLED', 'The sub2api user context is not enabled')

const LABELS: Record<Locale, Record<string, string>> = {
  zh: {
    balance: '余额',
    allowedGroups: '授权分组',
    lastUsedAt: '最近使用',
    requests7d: '近 7 天请求数',
    tokens7d: '近 7 天 Token 数',
    cost7d: '近 7 天消费',
  },
  en: {
    balance: 'Balance',
    allowedGroups: 'Allowed groups',
    lastUsedAt: 'Last used',
    requests7d: 'Requests (7 days)',
    tokens7d: 'Tokens (7 days)',
    cost7d: 'Spend (7 days)',
  },
}

const usd = (n: number) => `$${n.toFixed(2)}`
/** `2026-12-06 01:30 UTC`; null when sub2api's timestamp does not parse. */
function utcMinute(s: string): string | null {
  const ms = Date.parse(s)
  if (!Number.isFinite(ms)) return null
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

/**
 * The requester's sub2api account as seen by its admin API (balance, granted groups, last use,
 * last 7 days of usage), for staff who can see the ticket. Off unless an admin enabled it and
 * stored an admin API key: 409 USER_CONTEXT_DISABLED. Any sub2api failure is 502
 * SUB2API_UNAVAILABLE. Fields sub2api does not report (e.g. a scoped key without that
 * permission) are left out. Labels follow the viewer's locale.
 */
export async function fetchRequesterContext(
  deps: AppDeps,
  viewer: Viewer,
  number: number,
): Promise<RequesterContextDto> {
  const ticket = await findVisible(deps, viewer, number)
  const settings = await readStored(deps)
  if (!settings.enabled || !settings.apiKeySealed) throw disabled()
  let apiKey: string
  try {
    apiKey = await openSecret(deps.env.APP_SECRET, settings.apiKeySealed)
  } catch (err) {
    if (!(err instanceof SecretBoxError)) throw err
    deps.logger.error(
      'user context: the stored sub2api admin key cannot be read (APP_SECRET changed?)',
    )
    throw disabled()
  }
  const requester = await deps.db
    .selectFrom('users')
    .select('sub2apiUserId')
    .where('id', '=', ticket.requesterId)
    .executeTakeFirstOrThrow()

  const base = deps.env.SUB2API_BASE_URL
  const id = requester.sub2apiUserId
  let user: Awaited<ReturnType<typeof fetchAdminUser>>
  let usage: Awaited<ReturnType<typeof fetchAdminUsageWeek>>
  let groupNames = new Map<number, string>()
  try {
    ;[user, usage] = await Promise.all([
      fetchAdminUser(base, apiKey, id, deps.fetch),
      fetchAdminUsageWeek(base, apiKey, id, deps.fetch),
    ])
    if (user.allowedGroups && user.allowedGroups.length > 0) {
      groupNames = await fetchAdminGroupNames(base, apiKey, deps.fetch)
    }
  } catch (err) {
    if (err instanceof Sub2apiUnavailableError) {
      deps.logger.warn('user context: sub2api lookup failed', {
        code: err.code,
        kind: err.kind,
        upstream_status: err.upstreamStatus,
      })
    }
    throw err
  }

  const label = LABELS[viewer.user.locale === 'en' ? 'en' : 'zh']
  const fields: RequesterContextDto['fields'] = []
  const add = (key: string, value: string | null) => {
    if (value !== null) fields.push({ key, label: label[key] as string, value })
  }
  add('balance', user.balance === null ? null : usd(user.balance))
  add(
    'allowedGroups',
    user.allowedGroups === null
      ? null
      : user.allowedGroups.length === 0
        ? '—'
        : user.allowedGroups.map((g) => groupNames.get(g) ?? `#${g}`).join(', '),
  )
  add('lastUsedAt', user.lastUsedAt === null ? null : utcMinute(user.lastUsedAt))
  add('requests7d', usage.totalRequests === null ? null : String(usage.totalRequests))
  add('tokens7d', usage.totalTokens === null ? null : String(usage.totalTokens))
  add('cost7d', usage.totalActualCost === null ? null : usd(usage.totalActualCost))
  return { fields, fetchedAt: deps.now() }
}
