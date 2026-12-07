ALTER TABLE users ADD COLUMN locale TEXT;

CREATE TABLE notification_prefs (
  user_id TEXT PRIMARY KEY REFERENCES users (id),
  prefs_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE notification_events (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets (id),
  recipient_id TEXT NOT NULL REFERENCES users (id),
  kind TEXT NOT NULL,
  actor_id TEXT,
  message_id TEXT,
  payload_json TEXT,
  created_at INTEGER NOT NULL,
  outbox_id TEXT
);
CREATE INDEX notification_events_group_idx ON notification_events (outbox_id, recipient_id, ticket_id, created_at);

CREATE TABLE email_outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ticket_id TEXT,
  recipient_id TEXT,
  to_email TEXT NOT NULL,
  locale TEXT NOT NULL,
  subject TEXT NOT NULL,
  text_body TEXT NOT NULL,
  html_body TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  lease_until INTEGER,
  last_error TEXT,
  provider_message_id TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX email_outbox_status_next_idx ON email_outbox (status, next_attempt_at);
CREATE INDEX email_outbox_created_idx ON email_outbox (created_at);

CREATE TABLE email_templates (
  kind TEXT NOT NULL,
  locale TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, locale)
);
