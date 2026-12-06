import type { Selectable } from 'kysely'
import { atomic } from '../db/atomic'
import type { CategoriesTable, Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import { auditQuery } from './audit'

export interface CategoryView {
  id: string
  nameZh: string
  nameEn: string
  descriptionZh: string | null
  descriptionEn: string | null
  sort: number
  active: boolean
  createdAt: number
  updatedAt: number
}

const toView = (r: Selectable<CategoriesTable>): CategoryView => ({
  id: r.id,
  nameZh: r.nameZh,
  nameEn: r.nameEn,
  descriptionZh: r.descriptionZh,
  descriptionEn: r.descriptionEn,
  sort: Number(r.sort),
  active: Number(r.active) === 1,
  createdAt: Number(r.createdAt),
  updatedAt: Number(r.updatedAt),
})

export async function listCategories(
  db: Db,
  opts: { activeOnly: boolean },
): Promise<CategoryView[]> {
  let q = db.selectFrom('categories').selectAll()
  if (opts.activeOnly) q = q.where('active', '=', 1)
  const rows = await q
    .orderBy('sort', 'asc')
    .orderBy('nameZh', 'asc')
    .orderBy('id', 'asc')
    .execute()
  return rows.map(toView)
}

async function getCategory(db: Db, id: string): Promise<CategoryView | undefined> {
  const r = await db.selectFrom('categories').selectAll().where('id', '=', id).executeTakeFirst()
  return r ? toView(r) : undefined
}

export interface CategoryInput {
  nameZh: string
  nameEn: string
  descriptionZh?: string
  descriptionEn?: string
  sort: number
  active: boolean
}

export async function createCategory(
  deps: AppDeps,
  actorId: string,
  input: CategoryInput,
): Promise<CategoryView> {
  const { db } = deps
  const id = uuidv7()
  const now = deps.now()
  await atomic(db, deps.dialect, [
    db
      .insertInto('categories')
      .values({
        id,
        nameZh: input.nameZh,
        nameEn: input.nameEn,
        descriptionZh: input.descriptionZh ?? null,
        descriptionEn: input.descriptionEn ?? null,
        sort: input.sort,
        active: input.active ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      })
      .compile(),
    auditQuery(
      db,
      { actorId, action: 'category.create', targetType: 'category', targetId: id, data: input },
      now,
    ),
  ])
  return (await getCategory(db, id)) as CategoryView
}

export async function updateCategory(
  deps: AppDeps,
  actorId: string,
  id: string,
  patch: Partial<CategoryInput>,
): Promise<CategoryView> {
  const { db } = deps
  if (!(await getCategory(db, id))) throw new AppError(404, 'NOT_FOUND', 'Category not found')
  const now = deps.now()
  const set: Record<string, string | number | null> = { updatedAt: now }
  if (patch.nameZh !== undefined) set.nameZh = patch.nameZh
  if (patch.nameEn !== undefined) set.nameEn = patch.nameEn
  if (patch.descriptionZh !== undefined) set.descriptionZh = patch.descriptionZh
  if (patch.descriptionEn !== undefined) set.descriptionEn = patch.descriptionEn
  if (patch.sort !== undefined) set.sort = patch.sort
  if (patch.active !== undefined) set.active = patch.active ? 1 : 0
  await atomic(db, deps.dialect, [
    db.updateTable('categories').set(set).where('id', '=', id).compile(),
    auditQuery(
      db,
      { actorId, action: 'category.update', targetType: 'category', targetId: id, data: patch },
      now,
    ),
  ])
  return (await getCategory(db, id)) as CategoryView
}
