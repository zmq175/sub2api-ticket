CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  uploader_id TEXT NOT NULL REFERENCES users (id),
  ticket_id TEXT REFERENCES tickets (id),
  message_id TEXT REFERENCES messages (id),
  storage_key TEXT NOT NULL UNIQUE,
  mime TEXT NOT NULL,
  size BIGINT NOT NULL,
  width INTEGER,
  height INTEGER,
  filename TEXT,
  created_at BIGINT NOT NULL,
  linked_at BIGINT
);
CREATE INDEX attachments_message_idx ON attachments (message_id);
CREATE INDEX attachments_uploader_created_idx ON attachments (uploader_id, created_at);
CREATE INDEX attachments_unlinked_created_idx ON attachments (created_at) WHERE message_id IS NULL;

-- The daily upload byte quota accumulates byte counts here, which overflow INTEGER.
ALTER TABLE rate_limits ALTER COLUMN count TYPE BIGINT;
