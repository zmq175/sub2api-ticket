import { z } from 'zod'

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

/** `manifest.format` of every archive this program writes. */
export const BACKUP_FORMAT = 'sub2api-ticket-backup'
/** `manifest.formatVersion` this program writes and reads. */
export const BACKUP_FORMAT_VERSION = 1
/** Scheduled backup time of day (in `general.timezone`) when nothing is stored. */
export const DEFAULT_BACKUP_TIME = '03:00'
/** Finished backups kept when nothing is stored. */
export const DEFAULT_BACKUP_KEEP = 30
/** Lifetime of a signed backup download link. */
export const DOWNLOAD_LINK_TTL_MS = 300_000

/** Written into every manifest, for whoever opens the archive by hand. */
export const BACKUP_MANIFEST_NOTE =
  'settings fields named *Sealed are encrypted with a key derived from APP_SECRET; restore needs the same APP_SECRET or --drop-secrets'

/** Exit codes of `sub2api-ticket restore` (and `backup`), per the CLI contract. */
export const RESTORE_EXIT_CODES = {
  OK: 0,
  USAGE: 1,
  TARGET_NOT_EMPTY: 2,
  BACKUP_INCOMPATIBLE: 3,
  BACKUP_CORRUPT: 3,
  SECRET_MISMATCH: 4,
  STORAGE_FAILED: 5,
} as const

// ---------------------------------------------------------------------------------------------
// Settings (PUT bodies: complete objects, strict; GET returns the same shape)
// ---------------------------------------------------------------------------------------------

/** Days to keep, or 0 for "forever". */
const keepDays = (min: number) => z.union([z.literal(0), z.number().int().min(min).max(3650)])

export const BackupSettings = z.strictObject({
  enabled: z.boolean(),
  /** 'HH:MM', 00:00–23:59, in `general.timezone`. */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  keep: z.number().int().min(1).max(365),
  includeAttachments: z.boolean(),
})
export type BackupSettings = z.infer<typeof BackupSettings>
export const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  enabled: true,
  time: DEFAULT_BACKUP_TIME,
  keep: DEFAULT_BACKUP_KEEP,
  includeAttachments: false,
}

export const RetentionSettings = z.strictObject({
  outboxDays: keepDays(7),
  auditDays: keepDays(30),
  closedAttachmentDays: keepDays(30),
})
export type RetentionSettings = z.infer<typeof RetentionSettings>
export const DEFAULT_RETENTION_SETTINGS: RetentionSettings = {
  outboxDays: 90,
  auditDays: 0,
  closedAttachmentDays: 0,
}

// ---------------------------------------------------------------------------------------------
// Backup jobs (HTTP)
// ---------------------------------------------------------------------------------------------

export const BACKUP_STATUSES = ['queued', 'running', 'done', 'failed', 'deleting'] as const
export const BackupStatus = z.enum(BACKUP_STATUSES)
export type BackupStatus = z.infer<typeof BackupStatus>

export const BACKUP_TRIGGERS = ['schedule', 'manual'] as const
export type BackupTrigger = (typeof BACKUP_TRIGGERS)[number]

/** Why a backup job failed (`BackupDto.error.code`). */
export const BACKUP_ERROR_CODES = ['CPU_LIMIT', 'STEP_FAILED', 'TIMEOUT'] as const
export type BackupErrorCode = (typeof BACKUP_ERROR_CODES)[number]

/** `POST /api/admin/backups`. */
export const CreateBackupBody = z.strictObject({
  includeAttachments: z.boolean().optional(),
})
export type CreateBackupBody = z.infer<typeof CreateBackupBody>

export interface BackupDto {
  id: string
  status: BackupStatus
  trigger: BackupTrigger
  includeAttachments: boolean
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  createdBy: { id: string; name: string } | null
  appVersion: string
  schemaVersion: number | null
  /** Sum of the compressed sizes of the segments written so far. */
  sizeBytes: number
  progress: { table: string | null; rows: number; attachments: number }
  summary: {
    tables: Record<string, number>
    attachments: { count: number; bytes: number; missing: number }
  } | null
  error: { code: BackupErrorCode; message: string } | null
}

/** `POST /api/admin/backups/:id/download-link`. */
export interface DownloadLinkDto {
  /** `/api/backup-download/{id}?u={adminUserId}&exp={ms}&sig={base64url}` */
  url: string
  /** Equals `exp` in the url. */
  expiresAt: number
}

// ---------------------------------------------------------------------------------------------
// Archive format (version 1)
// ---------------------------------------------------------------------------------------------

const ms = z.number().int().min(0)

/** `manifest.json`, the first entry. Unknown keys are allowed (forward compatible). */
export const BackupManifest = z.looseObject({
  format: z.literal(BACKUP_FORMAT),
  /** Checked by the reader: a newer version is BACKUP_INCOMPATIBLE, not a parse failure. */
  formatVersion: z.number().int().min(1),
  backupId: z.uuid(),
  appVersion: z.string().min(1).max(100),
  /** Number of the latest applied migration, e.g. 6. */
  schemaVersion: z.number().int().min(1),
  /** File name of the latest applied migration, e.g. '0006_backup.sql'. */
  schemaMigration: z.string().regex(/^\d{4}_[a-z0-9_]+\.sql$/),
  createdAt: ms,
  asOf: ms,
  source: z.looseObject({
    dialect: z.enum(['sqlite', 'postgres', 'd1']),
    runtime: z.enum(['node', 'workers', 'cli']),
  }),
  /** In write order. */
  tables: z.array(z.string()),
  includeAttachments: z.boolean(),
  /** Always set by this program; null means "cannot confirm APP_SECRET" (restore needs --drop-secrets). */
  secretCheck: z.string().nullable(),
  note: z.string(),
})
export type BackupManifest = z.infer<typeof BackupManifest>

/** At most this many missing storage keys are listed in `summary.json`. */
export const BACKUP_MISSING_LIST_MAX = 100

/** `summary.json`, the last entry. */
export const BackupSummary = z.looseObject({
  backupId: z.uuid(),
  finishedAt: ms,
  tables: z.record(z.string(), z.number().int().min(0)),
  attachments: z.looseObject({
    count: z.number().int().min(0),
    bytes: z.number().int().min(0),
    /** Attachment rows whose object was missing (at most 100); the backup still succeeds. */
    missing: z.array(z.string()).max(BACKUP_MISSING_LIST_MAX),
  }),
})
export type BackupSummary = z.infer<typeof BackupSummary>

/** The single JSON line `sub2api-ticket restore` prints on stdout. */
export const RestoreReport = z.object({
  ok: z.boolean(),
  backupId: z.string(),
  schemaVersion: z.number().int(),
  /**
   * The newest migration this command line knows: the schema of the restored database and of a
   * `--to-d1-sql` file (scripts/cloudflare/restore.sh compares it with the D1 database).
   */
  targetMigration: z.string(),
  tables: z.record(
    z.string(),
    z.object({
      rows: z.number().int().min(0),
      dropped: z.number().int().min(0),
      nulled: z.number().int().min(0),
    }),
  ),
  /**
   * Indexes per table the restore empties or fills (primary-key autoindexes included), in the
   * newest schema: scripts/cloudflare/restore.sh estimates D1 rows written as rows × (1 + indexes).
   */
  indexes: z.record(z.string(), z.number().int().min(0)),
  attachments: z.object({ restored: z.number().int().min(0), missing: z.number().int().min(0) }),
  secrets: z.enum(['kept', 'dropped']),
})
export type RestoreReport = z.infer<typeof RestoreReport>
