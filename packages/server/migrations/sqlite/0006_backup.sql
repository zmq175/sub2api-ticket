-- P5: backup jobs, purge marker for attachments removed by the retention policy, and indexes for
-- the retention and rate-limit cleanups. `backups` has no foreign keys: restore empties `users`.
CREATE TABLE backups (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  scheduled_for TEXT,
  include_attachments INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  as_of INTEGER,
  app_version TEXT NOT NULL,
  schema_version INTEGER,
  state_json TEXT NOT NULL,
  segments INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT,
  slice_rows INTEGER NOT NULL,
  kills INTEGER NOT NULL DEFAULT 0,
  clean_steps INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  step_started_at INTEGER,
  lease_until INTEGER,
  error_code TEXT,
  error TEXT,
  deleted_segments INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
-- One scheduled run per local day; manual runs are not limited here.
CREATE UNIQUE INDEX backups_schedule_uq ON backups (scheduled_for) WHERE trigger = 'schedule';
-- One active (queued or running) job at a time, also under concurrent creates.
CREATE UNIQUE INDEX backups_active_uq ON backups ((status IN ('queued', 'running')))
  WHERE status IN ('queued', 'running');
CREATE INDEX backups_status_created_idx ON backups (status, created_at);

ALTER TABLE attachments ADD COLUMN purged_at INTEGER;
-- Retention: unpurged files by upload time (the closed-ticket purge reads only files older than
-- its cutoff that are still stored; purged history drops out of the index).
CREATE INDEX attachments_unpurged_created_idx ON attachments (created_at) WHERE purged_at IS NULL;

CREATE INDEX rate_limits_window_idx ON rate_limits (window_start);
CREATE INDEX notification_events_created_idx ON notification_events (created_at);
