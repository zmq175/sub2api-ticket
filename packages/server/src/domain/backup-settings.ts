import { BackupSettings, DEFAULT_BACKUP_SETTINGS } from '@sub2api-ticket/shared'
import { atomic } from '../db/atomic'
import type { AppDeps } from '../deps'
import { auditQuery } from './audit'
import { mergeFields, readSettingsJson, settingWriteQuery } from './settings'
import { BACKUP_KEY } from './settings-keys'

/** Stored value (from `readSettingsJson`), field by field over the defaults. */
export function backupSettingsFrom(stored: unknown): BackupSettings {
  return mergeFields(BackupSettings.shape, DEFAULT_BACKUP_SETTINGS, stored)
}

/** One query. */
export async function getBackupSettings(deps: Pick<AppDeps, 'db'>): Promise<BackupSettings> {
  const rows = await readSettingsJson(deps.db, [BACKUP_KEY])
  return backupSettingsFrom(rows.get(BACKUP_KEY))
}

/** Saves the complete settings; audited as `settings.update { key }`. */
export async function putBackupSettings(
  deps: AppDeps,
  actorId: string,
  v: BackupSettings,
): Promise<BackupSettings> {
  const now = deps.now()
  await atomic(deps.db, deps.dialect, [
    settingWriteQuery(deps.db, BACKUP_KEY, v, now),
    auditQuery(
      deps.db,
      {
        actorId,
        action: 'settings.update',
        targetType: 'settings',
        targetId: BACKUP_KEY,
        data: { key: BACKUP_KEY },
      },
      now,
    ),
  ])
  return v
}
