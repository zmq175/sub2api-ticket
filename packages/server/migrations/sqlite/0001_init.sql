CREATE TABLE users (
  id TEXT PRIMARY KEY,
  sub2api_user_id INTEGER NOT NULL UNIQUE,
  email TEXT NOT NULL,
  username TEXT NOT NULL,
  sub2api_role TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE team_members (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE REFERENCES users (id),
  sub2api_user_id INTEGER,
  email_lower TEXT,
  role TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX team_members_email_lower_uq ON team_members (email_lower) WHERE email_lower IS NOT NULL;
CREATE UNIQUE INDEX team_members_sub2api_user_id_uq ON team_members (sub2api_user_id) WHERE sub2api_user_id IS NOT NULL;

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  name_zh TEXT NOT NULL,
  name_en TEXT NOT NULL,
  description_zh TEXT,
  description_en TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE tickets (
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  requester_id TEXT NOT NULL REFERENCES users (id),
  subject TEXT NOT NULL,
  category_id TEXT NOT NULL REFERENCES categories (id),
  priority TEXT NOT NULL,
  status TEXT NOT NULL,
  assignee_id TEXT REFERENCES users (id),
  context_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  first_response_at INTEGER,
  resolved_at INTEGER,
  closed_at INTEGER,
  last_user_reply_at INTEGER,
  last_agent_reply_at INTEGER
);
CREATE INDEX tickets_requester_status_idx ON tickets (requester_id, status);
CREATE INDEX tickets_status_assignee_idx ON tickets (status, assignee_id);
CREATE INDEX tickets_last_activity_idx ON tickets (last_activity_at);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets (id),
  author_id TEXT REFERENCES users (id),
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  event_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX messages_ticket_created_idx ON messages (ticket_id, created_at);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  data_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
INSERT INTO counters (name, value) VALUES ('ticket_number', 0);

CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
