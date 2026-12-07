import type { AuditDto, AuditQuery } from '@sub2api-ticket/shared'
import type { Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { CSV_MAX_ROWS, capRows, toCsv } from './csv'

type Filters = Omit<AuditQuery, 'page' | 'pageSize'>

/** Audit rows matching the filters (all optional; `from` / `to` inclusive), with the actor joined. */
function filtered(db: Db, q: Filters) {
  let base = db.selectFrom('auditLogs as a')
  if (q.action !== undefined) base = base.where('a.action', '=', q.action)
  if (q.actorId !== undefined) base = base.where('a.actorId', '=', q.actorId)
  if (q.targetType !== undefined) base = base.where('a.targetType', '=', q.targetType)
  if (q.from !== undefined) base = base.where('a.createdAt', '>=', q.from)
  if (q.to !== undefined) base = base.where('a.createdAt', '<=', q.to)
  return base
}

function rowsQuery(db: Db, q: Filters) {
  return filtered(db, q)
    .leftJoin('users as u', 'u.id', 'a.actorId')
    .select([
      'a.id as id',
      'a.actorId as actorId',
      'u.username as actorName',
      'a.action as action',
      'a.targetType as targetType',
      'a.targetId as targetId',
      'a.dataJson as dataJson',
      'a.createdAt as createdAt',
    ])
    .orderBy('a.createdAt', 'desc')
    .orderBy('a.id', 'desc')
}

type Row = Awaited<ReturnType<ReturnType<typeof rowsQuery>['execute']>>[number]

function parseData(s: string | null): unknown {
  if (s === null) return null
  try {
    return JSON.parse(s)
  } catch {
    return s
  }
}

function toDto(r: Row): AuditDto {
  return {
    id: r.id,
    // An actor whose user row is gone still shows its id.
    actor: r.actorId === null ? null : { id: r.actorId, name: r.actorName ?? '' },
    action: r.action,
    targetType: r.targetType,
    targetId: r.targetId,
    data: parseData(r.dataJson),
    createdAt: Number(r.createdAt),
  }
}

/** `GET /api/admin/audit`: newest first, paged. Two queries. */
export async function listAudit(
  deps: Pick<AppDeps, 'db'>,
  q: AuditQuery,
): Promise<{ items: AuditDto[]; total: number; page: number; pageSize: number }> {
  const [total, rows] = await Promise.all([
    filtered(deps.db, q)
      .select((eb) => eb.fn.countAll().as('n'))
      .executeTakeFirstOrThrow(),
    rowsQuery(deps.db, q)
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize)
      .execute(),
  ])
  return { items: rows.map(toDto), total: Number(total.n), page: q.page, pageSize: q.pageSize }
}

const HEADER = ['createdAt', 'actorId', 'actorName', 'action', 'targetType', 'targetId', 'data']

/**
 * `GET /api/admin/audit.csv`: the same rows as the list (paging ignored), newest first, at most
 * `CSV_MAX_ROWS` plus the truncation notice. One query. `createdAt` is ISO 8601 (UTC); `data` is
 * the stored JSON.
 */
export async function auditCsv(deps: Pick<AppDeps, 'db'>, q: Filters): Promise<string> {
  const rows = await rowsQuery(deps.db, q)
    .limit(CSV_MAX_ROWS + 1)
    .execute()
  const body = rows.map((r) => {
    const d = toDto(r)
    return [
      new Date(d.createdAt).toISOString(),
      d.actor?.id ?? '',
      d.actor?.name ?? '',
      d.action,
      d.targetType,
      d.targetId,
      r.dataJson ?? '',
    ]
  })
  return toCsv([HEADER, ...capRows(body)])
}
