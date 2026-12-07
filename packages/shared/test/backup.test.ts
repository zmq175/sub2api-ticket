import { expect, test } from 'vitest'
import {
  BACKUP_FORMAT,
  BACKUP_MANIFEST_NOTE,
  BackupManifest,
  BackupSettings,
  BackupSummary,
  CreateBackupBody,
  DEFAULT_BACKUP_SETTINGS,
  DEFAULT_RETENTION_SETTINGS,
  RestoreReport,
  RetentionSettings,
} from '../src/index'

const id = '0190a5c0-0000-7000-8000-000000000001'

test('BackupSettings: defaults are valid, PUT body is complete and strict', () => {
  expect(DEFAULT_BACKUP_SETTINGS).toEqual({
    enabled: true,
    time: '03:00',
    keep: 30,
    includeAttachments: false,
  })
  expect(BackupSettings.parse(DEFAULT_BACKUP_SETTINGS)).toEqual(DEFAULT_BACKUP_SETTINGS)
  const ok = (v: object) => BackupSettings.safeParse({ ...DEFAULT_BACKUP_SETTINGS, ...v }).success
  expect(ok({ time: '00:00' })).toBe(true)
  expect(ok({ time: '23:59' })).toBe(true)
  expect(ok({ time: '24:00' })).toBe(false)
  expect(ok({ time: '3:00' })).toBe(false)
  expect(ok({ keep: 1 })).toBe(true)
  expect(ok({ keep: 365 })).toBe(true)
  expect(ok({ keep: 0 })).toBe(false)
  expect(ok({ keep: 366 })).toBe(false)
  expect(ok({ extra: 1 })).toBe(false)
  expect(BackupSettings.safeParse({ enabled: true }).success).toBe(false)
})

test('RetentionSettings: 0 means forever, otherwise the per-field minimum applies', () => {
  expect(DEFAULT_RETENTION_SETTINGS).toEqual({
    outboxDays: 90,
    auditDays: 0,
    closedAttachmentDays: 0,
  })
  expect(RetentionSettings.parse(DEFAULT_RETENTION_SETTINGS)).toEqual(DEFAULT_RETENTION_SETTINGS)
  const ok = (v: object) =>
    RetentionSettings.safeParse({ ...DEFAULT_RETENTION_SETTINGS, ...v }).success
  for (const [field, min] of [
    ['outboxDays', 7],
    ['auditDays', 30],
    ['closedAttachmentDays', 30],
  ] as const) {
    expect(ok({ [field]: 0 })).toBe(true)
    expect(ok({ [field]: min })).toBe(true)
    expect(ok({ [field]: min - 1 })).toBe(false)
    expect(ok({ [field]: 3650 })).toBe(true)
    expect(ok({ [field]: 3651 })).toBe(false)
    expect(ok({ [field]: min + 0.5 })).toBe(false)
  }
  expect(ok({ extra: 1 })).toBe(false)
})

test('CreateBackupBody is strict', () => {
  expect(CreateBackupBody.parse({})).toEqual({})
  expect(CreateBackupBody.parse({ includeAttachments: true })).toEqual({ includeAttachments: true })
  expect(CreateBackupBody.safeParse({ other: true }).success).toBe(false)
})

const manifest = {
  format: BACKUP_FORMAT,
  formatVersion: 1,
  backupId: id,
  appVersion: '0.1.0',
  schemaVersion: 6,
  schemaMigration: '0006_backup.sql',
  createdAt: 1,
  asOf: 1,
  source: { dialect: 'sqlite', runtime: 'node' },
  tables: ['counters'],
  includeAttachments: false,
  secretCheck: null,
  note: BACKUP_MANIFEST_NOTE,
}

test('BackupManifest keeps unknown keys and rejects a foreign format', () => {
  expect(BackupManifest.parse({ ...manifest, future: 1 })).toMatchObject({ future: 1 })
  expect(BackupManifest.parse({ ...manifest, secretCheck: 'abc' }).secretCheck).toBe('abc')
  // A newer version still parses: the reader reports it as BACKUP_INCOMPATIBLE.
  expect(BackupManifest.safeParse({ ...manifest, formatVersion: 2 }).success).toBe(true)
  expect(BackupManifest.safeParse({ ...manifest, format: 'other' }).success).toBe(false)
  expect(BackupManifest.safeParse({ ...manifest, schemaMigration: '../x.sql' }).success).toBe(false)
  const { secretCheck: _, ...noCheck } = manifest
  expect(BackupManifest.safeParse(noCheck).success).toBe(false)
})

test('BackupSummary lists at most 100 missing keys; RestoreReport shape', () => {
  const summary = {
    backupId: id,
    finishedAt: 2,
    tables: { counters: 1 },
    attachments: { count: 0, bytes: 0, missing: [] as string[] },
  }
  expect(BackupSummary.parse(summary)).toEqual(summary)
  const many = {
    ...summary,
    attachments: { ...summary.attachments, missing: Array(101).fill('k') },
  }
  expect(BackupSummary.safeParse(many).success).toBe(false)
  const report = {
    ok: true,
    backupId: id,
    schemaVersion: 6,
    targetMigration: '0006_backup.sql',
    tables: { users: { rows: 1, dropped: 0, nulled: 0 } },
    indexes: { users: 2 },
    attachments: { restored: 0, missing: 0 },
    secrets: 'kept',
  }
  expect(RestoreReport.parse(report)).toEqual(report)
  expect(RestoreReport.safeParse({ ...report, secrets: 'lost' }).success).toBe(false)
  const { targetMigration: _, ...withoutTarget } = report
  expect(RestoreReport.safeParse(withoutTarget).success).toBe(false)
  // restore.sh estimates D1 rows written from the index counts
  const { indexes: __, ...withoutIndexes } = report
  expect(RestoreReport.safeParse(withoutIndexes).success).toBe(false)
})
