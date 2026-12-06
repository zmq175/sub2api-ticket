import type { CompiledQuery } from 'kysely'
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

export async function writeAudit(db: Db, e: AuditEntry, now = Date.now()): Promise<void> {
  await db.executeQuery(auditQuery(db, e, now))
}
