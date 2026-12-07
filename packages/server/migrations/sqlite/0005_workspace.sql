-- P4: SLA, rating and status-change columns, tags, canned replies, presence, default assignee and
-- round-robin bookkeeping, indexes for queues, automation and the audit log.
ALTER TABLE tickets ADD COLUMN first_response_due_at INTEGER;
ALTER TABLE tickets ADD COLUMN resolve_due_at INTEGER;
ALTER TABLE tickets ADD COLUMN sla_paused_at INTEGER;
ALTER TABLE tickets ADD COLUMN sla_paused_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tickets ADD COLUMN sla_warned_at INTEGER;
ALTER TABLE tickets ADD COLUMN status_changed_at INTEGER;
ALTER TABLE tickets ADD COLUMN rating INTEGER;
ALTER TABLE tickets ADD COLUMN rating_comment TEXT;
ALTER TABLE tickets ADD COLUMN rated_at INTEGER;

-- Existing tickets: waiting_user and resolved drive auto-resolve/close, so their clock starts at
-- the upgrade (otherwise the first automation run would resolve, mail and close years-old tickets).
-- Other statuses get a best guess of when they reached their current status. SLA dues stay NULL.
UPDATE tickets SET status_changed_at = CASE
  WHEN status IN ('waiting_user', 'resolved') THEN CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHEN status = 'closed' THEN COALESCE(closed_at, updated_at)
  ELSE updated_at
END;

CREATE INDEX tickets_status_resolve_due_idx ON tickets (status, resolve_due_at);
CREATE INDEX tickets_status_changed_idx ON tickets (status, status_changed_at);

CREATE TABLE tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_lower TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE ticket_tags (
  ticket_id TEXT NOT NULL REFERENCES tickets (id),
  tag_id TEXT NOT NULL REFERENCES tags (id),
  PRIMARY KEY (ticket_id, tag_id)
);
CREATE INDEX ticket_tags_tag_idx ON ticket_tags (tag_id);

CREATE TABLE canned_replies (
  id TEXT PRIMARY KEY,
  owner_id TEXT REFERENCES users (id),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users (id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX canned_replies_owner_idx ON canned_replies (owner_id);

CREATE TABLE ticket_presence (
  ticket_id TEXT NOT NULL REFERENCES tickets (id),
  user_id TEXT NOT NULL REFERENCES users (id),
  mode TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ticket_id, user_id)
);

ALTER TABLE categories ADD COLUMN default_assignee_id TEXT REFERENCES users (id);
ALTER TABLE team_members ADD COLUMN last_assigned_at INTEGER;

CREATE INDEX audit_logs_created_idx ON audit_logs (created_at);
CREATE INDEX audit_logs_target_idx ON audit_logs (target_type, target_id);
