import type { CannedBody, CannedReplyDto } from '@sub2api-ticket/shared'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import type { Viewer } from './tickets'

/**
 * Canned replies. Personal ones (`owner_id` set) belong to one staff member; shared ones
 * (`owner_id` null) are usable by every agent and managed by admins only. Anything else is
 * 403 FORBIDDEN. Variables are substituted by the client at insert time.
 */

const forbidden = () => new AppError(403, 'FORBIDDEN', 'You cannot change this canned reply')
const notFound = () => new AppError(404, 'NOT_FOUND', 'Canned reply not found')

type Row = {
  id: string
  ownerId: string | null
  title: string
  body: string
  updatedAt: number
}

const toDto = (r: Row): CannedReplyDto => ({
  id: r.id,
  title: r.title,
  body: r.body,
  shared: r.ownerId === null,
  ownerId: r.ownerId,
  updatedAt: r.updatedAt,
})

/** The viewer's own replies plus the shared ones, by title. */
export async function listCanned(
  deps: AppDeps,
  viewer: Viewer,
): Promise<{ items: CannedReplyDto[] }> {
  const rows = await deps.db
    .selectFrom('cannedReplies')
    .select(['id', 'ownerId', 'title', 'body', 'updatedAt'])
    .where((eb) => eb.or([eb('ownerId', 'is', null), eb('ownerId', '=', viewer.user.id)]))
    .orderBy('title')
    .orderBy('id')
    .execute()
  return { items: rows.map(toDto) }
}

/** Shared replies need an admin. */
const mayWriteShared = (viewer: Viewer) => viewer.role === 'admin'

export async function createCanned(
  deps: AppDeps,
  viewer: Viewer,
  body: CannedBody,
): Promise<CannedReplyDto> {
  if (body.shared && !mayWriteShared(viewer)) throw forbidden()
  const now = deps.now()
  const row = {
    id: uuidv7(),
    ownerId: body.shared ? null : viewer.user.id,
    title: body.title,
    body: body.body,
    createdBy: viewer.user.id,
    createdAt: now,
    updatedAt: now,
  }
  await deps.db.insertInto('cannedReplies').values(row).execute()
  return toDto(row)
}

async function findEditable(deps: AppDeps, viewer: Viewer, id: string) {
  const row = await deps.db
    .selectFrom('cannedReplies')
    .select(['id', 'ownerId', 'title', 'body', 'updatedAt'])
    .where('id', '=', id)
    .executeTakeFirst()
  if (!row) throw notFound()
  const allowed = row.ownerId === null ? mayWriteShared(viewer) : row.ownerId === viewer.user.id
  if (!allowed) throw forbidden()
  return row
}

/** Full replacement. Making a reply shared (or keeping it shared) needs an admin. */
export async function updateCanned(
  deps: AppDeps,
  viewer: Viewer,
  id: string,
  body: CannedBody,
): Promise<CannedReplyDto> {
  await findEditable(deps, viewer, id)
  if (body.shared && !mayWriteShared(viewer)) throw forbidden()
  const next = {
    ownerId: body.shared ? null : viewer.user.id,
    title: body.title,
    body: body.body,
    updatedAt: deps.now(),
  }
  await deps.db.updateTable('cannedReplies').set(next).where('id', '=', id).execute()
  return toDto({ id, ...next })
}

export async function deleteCanned(deps: AppDeps, viewer: Viewer, id: string): Promise<void> {
  await findEditable(deps, viewer, id)
  await deps.db.deleteFrom('cannedReplies').where('id', '=', id).execute()
}
