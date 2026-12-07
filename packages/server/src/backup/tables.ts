// Workers-safe. The exported tables of archive format 1 (schema 6), in write order; restore empties
// them in reverse order. A migration that adds a table or column must update this list (enforced
// by test/backup-format.test.ts against the live schema).

export interface ParentRule {
  /** Column of this table that references `table`'s primary key. */
  column: string
  table: string
  /** When the parent row is missing on restore: drop this row, or set the column to NULL. */
  onMissing: 'drop' | 'null'
}

export interface TableSpec {
  /** Database (snake_case) table name. */
  name: string
  /** Primary key columns (snake_case), in key order: rows are written in ascending key order. */
  pk: string[]
  /** Append-style table: only rows with `created_at <= asOf` are exported. */
  asOf: boolean
  /** Rows per read. */
  pageRows: number
  parents: ParentRule[]
}

const drop = (column: string, table: string): ParentRule => ({ column, table, onMissing: 'drop' })
const nul = (column: string, table: string): ParentRule => ({ column, table, onMissing: 'null' })

export const BACKUP_TABLES: readonly TableSpec[] = [
  { name: 'counters', pk: ['name'], asOf: false, pageRows: 500, parents: [] },
  { name: 'settings', pk: ['key'], asOf: false, pageRows: 20, parents: [] },
  { name: 'users', pk: ['id'], asOf: false, pageRows: 500, parents: [] },
  {
    name: 'team_members',
    pk: ['id'],
    asOf: false,
    pageRows: 500,
    parents: [nul('user_id', 'users')],
  },
  {
    name: 'categories',
    pk: ['id'],
    asOf: false,
    pageRows: 500,
    parents: [nul('default_assignee_id', 'users')],
  },
  { name: 'tags', pk: ['id'], asOf: false, pageRows: 500, parents: [] },
  {
    name: 'canned_replies',
    pk: ['id'],
    asOf: false,
    pageRows: 500,
    // NULL owner would turn a personal reply into a team-wide one: drop instead.
    parents: [drop('owner_id', 'users'), drop('created_by', 'users')],
  },
  { name: 'email_templates', pk: ['kind', 'locale'], asOf: false, pageRows: 500, parents: [] },
  {
    name: 'notification_prefs',
    pk: ['user_id'],
    asOf: false,
    pageRows: 500,
    parents: [drop('user_id', 'users')],
  },
  {
    name: 'tickets',
    pk: ['id'],
    asOf: true,
    pageRows: 500,
    parents: [
      drop('requester_id', 'users'),
      drop('category_id', 'categories'),
      nul('assignee_id', 'users'),
    ],
  },
  {
    name: 'messages',
    pk: ['id'],
    asOf: true,
    pageRows: 200,
    parents: [drop('ticket_id', 'tickets'), nul('author_id', 'users')],
  },
  {
    name: 'attachments',
    pk: ['id'],
    asOf: true,
    pageRows: 500,
    // A NULL message_id would make the orphan purge delete the row and its object (ruling P5-P2).
    parents: [
      drop('uploader_id', 'users'),
      drop('message_id', 'messages'),
      nul('ticket_id', 'tickets'),
    ],
  },
  {
    name: 'ticket_tags',
    pk: ['ticket_id', 'tag_id'],
    asOf: false,
    pageRows: 500,
    parents: [drop('ticket_id', 'tickets'), drop('tag_id', 'tags')],
  },
  {
    name: 'notification_events',
    pk: ['id'],
    asOf: true,
    pageRows: 500,
    parents: [drop('ticket_id', 'tickets'), drop('recipient_id', 'users')],
  },
  { name: 'email_outbox', pk: ['id'], asOf: true, pageRows: 100, parents: [] },
  { name: 'audit_logs', pk: ['id'], asOf: true, pageRows: 500, parents: [] },
]
