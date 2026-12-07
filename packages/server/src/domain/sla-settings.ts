import {
  AutomationSettings,
  DEFAULT_SLA_TARGETS,
  GeneralSettings,
  SlaSettings,
} from '@sub2api-ticket/shared'
import { atomic } from '../db/atomic'
import type { AppDeps } from '../deps'
import { auditQuery } from './audit'
import { GENERAL_KEY } from './email-settings'
import { DEFAULT_TIMEZONE } from './general-settings'
import { mergeFields, readSettingsJson, settingWriteQuery } from './settings'
import { hoursOf, type SlaContext } from './sla'

const SLA_KEY = 'sla'
const AUTOMATION_KEY = 'automation'

const SLA_DEFAULTS: SlaSettings = {
  enabled: true,
  targets: DEFAULT_SLA_TARGETS,
  businessHours: { mode: '24x7' },
}
const AUTOMATION_DEFAULTS: AutomationSettings = {
  autoResolveDays: 7,
  autoCloseDays: 7,
  autoAssign: 'none',
}

const parseSla = (stored: unknown) => mergeFields(SlaSettings.shape, SLA_DEFAULTS, stored)

/** Stored value, field by field over the defaults (a bad row must not break ticket writes). One query. */
export async function getSlaSettings(deps: Pick<AppDeps, 'db'>): Promise<SlaSettings> {
  const rows = await readSettingsJson(deps.db, [SLA_KEY])
  return parseSla(rows.get(SLA_KEY))
}

/**
 * SLA settings plus business hours in `general.timezone`, for the ticket write path. One query.
 * A deadline too far out to compute (sparse hours, huge target) is logged and stored as NULL.
 */
export async function getSlaContext(deps: Pick<AppDeps, 'db' | 'logger'>): Promise<SlaContext> {
  const rows = await readSettingsJson(deps.db, [SLA_KEY, GENERAL_KEY])
  const settings = parseSla(rows.get(SLA_KEY))
  const { timezone } = mergeFields(
    { timezone: GeneralSettings.shape.timezone },
    { timezone: DEFAULT_TIMEZONE },
    rows.get(GENERAL_KEY),
  )
  return {
    settings,
    hours: hoursOf(settings, timezone),
    onOverflow: (info) => deps.logger.warn('sla deadline out of range, stored without SLA', info),
  }
}

export async function getAutomationSettings(
  deps: Pick<AppDeps, 'db'>,
): Promise<AutomationSettings> {
  const rows = await readSettingsJson(deps.db, [AUTOMATION_KEY])
  return mergeFields(AutomationSettings.shape, AUTOMATION_DEFAULTS, rows.get(AUTOMATION_KEY))
}

async function write<T>(deps: AppDeps, actorId: string, key: string, v: T): Promise<T> {
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    settingWriteQuery(deps.db, key, v, now),
    auditQuery(
      deps.db,
      {
        actorId,
        action: 'settings.update',
        targetType: 'settings',
        targetId: key,
        data: { key },
      },
      now,
    ),
  ])
  return v
}

/** Saves the complete settings. Existing tickets keep their deadlines until their next change. */
export function putSlaSettings(deps: AppDeps, actorId: string, v: SlaSettings) {
  return write(deps, actorId, SLA_KEY, v)
}

export function putAutomationSettings(deps: AppDeps, actorId: string, v: AutomationSettings) {
  return write(deps, actorId, AUTOMATION_KEY, v)
}
