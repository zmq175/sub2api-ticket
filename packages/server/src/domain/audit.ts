import { type CompiledQuery, type RawBuilder, sql } from 'kysely'
import type { Db } from '../db/schema'
import { uuidv7 } from '../ids'

export type AuditAction =
  | 'team.add'
  | 'team.update'
  | 'team.remove'
  | 'category.create'
  | 'category.update'
  | 'ticket.update'
  | 'ticket.assign'
  | 'settings.update'
  | 'email.settings'
  | 'email.notifications'
  | 'email.template.update'
  | 'email.template.reset'
  | 'email.test'
  | 'email.outbox.resend'
  | 'email.outbox.resend_failed'
  | 'links.revoke'
  | 'ticket.tags'
  | 'tag.rename'
  | 'tag.delete'
  | 'team.unassign_on_leave'
  | 'backup.create'
  | 'backup.delete'
  | 'backup.download'

export interface AuditEntry {
  actorId: string | null
  action: AuditAction
  targetType: string
  targetId: string
  data?: unknown
}

/** Compiled insert, so callers can put it in the same `atomic()` batch as the change it records. */
export function auditQuery(db: Db, e: AuditEntry, now: number): CompiledQuery {
  return db
    .insertInto('auditLogs')
    .values({
      id: uuidv7(),
      actorId: e.actorId,
      action: e.action,
      targetType: e.targetType,
      targetId: e.targetId,
      dataJson: e.data === undefined ? null : JSON.stringify(e.data),
      createdAt: now,
    })
    .compile()
}

/**
 * Like `auditQuery`, but only inserts when `guard` (a SQL boolean) holds; used for race-safe writes.
 * Pass `id` to check afterwards whether the row (and so the guarded change) landed.
 */
export function guardedAuditQuery(
  db: Db,
  e: AuditEntry,
  now: number,
  guard: RawBuilder<unknown>,
  id: string = uuidv7(),
): CompiledQuery {
  const data = e.data === undefined ? null : JSON.stringify(e.data)
  return sql`insert into audit_logs (id, actor_id, action, target_type, target_id, data_json, created_at)
    select cast(${id} as text), cast(${e.actorId} as text), cast(${e.action} as text),
      cast(${e.targetType} as text), cast(${e.targetId} as text), cast(${data} as text),
      cast(${now} as bigint)
    where ${guard}`.compile(db)
}

export async function writeAudit(db: Db, e: AuditEntry, now = Date.now()): Promise<void> {
  await db.executeQuery(auditQuery(db, e, now))
}
