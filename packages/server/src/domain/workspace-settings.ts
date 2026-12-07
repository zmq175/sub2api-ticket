import { WorkspaceSettings } from '@sub2api-ticket/shared'
import { atomic } from '../db/atomic'
import type { AppDeps } from '../deps'
import { auditQuery } from './audit'
import { mergeFields, readSettingsJson, settingWriteQuery } from './settings'

const KEY = 'workspace'
const DEFAULTS: WorkspaceSettings = { agentVisibility: 'all' }

/** Stored value, field by field over the defaults (a bad row must not break the queue). One query. */
export async function getWorkspaceSettings(deps: Pick<AppDeps, 'db'>): Promise<WorkspaceSettings> {
  const rows = await readSettingsJson(deps.db, [KEY])
  return mergeFields(WorkspaceSettings.shape, DEFAULTS, rows.get(KEY))
}

export async function putWorkspaceSettings(
  deps: AppDeps,
  actorId: string,
  v: WorkspaceSettings,
): Promise<WorkspaceSettings> {
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    settingWriteQuery(deps.db, KEY, v, now),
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
  return v
}
