import { CategoryBody, INT4_MAX, TeamMemberBody } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { z } from 'zod'
import { allowScoped, requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import { createCategory, listCategories, updateCategory } from '../domain/categories'
import { deleteTag, renameTag } from '../domain/tags'
import { addMember, listTeam, removeMember, updateMember } from '../domain/team'

const TeamPatchBody = z.object({
  role: z.enum(['agent', 'admin']).optional(),
  active: z.boolean().optional(),
})

const TagRenameBody = z.object({ name: z.string().max(200) })

// Built from explicit fields: `.partial()` on CategoryBody would re-apply its defaults.
const CategoryPatchBody = z.object({
  nameZh: CategoryBody.shape.nameZh.optional(),
  nameEn: CategoryBody.shape.nameEn.optional(),
  descriptionZh: CategoryBody.shape.descriptionZh,
  descriptionEn: CategoryBody.shape.descriptionEn,
  sort: z
    .number()
    .int()
    .min(-INT4_MAX - 1)
    .max(INT4_MAX)
    .optional(),
  active: z.boolean().optional(),
  defaultAssigneeId: CategoryBody.shape.defaultAssigneeId.removeDefault().optional(),
})

export function registerAdminRoutes(api: Hono, deps: AppDeps): void {
  const auth = requireAuth(deps)
  const admin = requireRole('admin')

  api.get('/admin/team', auth, admin, async (c) => c.json(await listTeam(deps.db)))
  api.post('/admin/team', auth, admin, async (c) => {
    const body = TeamMemberBody.parse(await c.req.json())
    return c.json(await addMember(deps, c.get('user').id, body), 201)
  })
  api.patch('/admin/team/:id', auth, admin, async (c) => {
    const body = TeamPatchBody.parse(await c.req.json())
    return c.json(await updateMember(deps, c.get('user').id, c.req.param('id'), body))
  })
  api.delete('/admin/team/:id', auth, admin, async (c) => {
    await removeMember(deps, c.get('user').id, c.req.param('id'))
    return c.json({ ok: true })
  })

  api.get('/admin/categories', auth, admin, async (c) =>
    c.json(await listCategories(deps.db, { activeOnly: false })),
  )
  api.post('/admin/categories', auth, admin, async (c) => {
    const body = CategoryBody.parse(await c.req.json())
    return c.json(await createCategory(deps, c.get('user').id, body), 201)
  })
  api.patch('/admin/categories/:id', auth, admin, async (c) => {
    const body = CategoryPatchBody.parse(await c.req.json())
    return c.json(await updateCategory(deps, c.get('user').id, c.req.param('id'), body))
  })

  // Listing is GET /api/agent/tags (routes/workspace.ts).
  api.patch('/admin/tags/:id', auth, admin, async (c) => {
    const body = TagRenameBody.parse(await c.req.json())
    return c.json(await renameTag(deps, c.get('user').id, c.req.param('id'), body.name))
  })
  api.delete('/admin/tags/:id', auth, admin, async (c) => {
    await deleteTag(deps, c.get('user').id, c.req.param('id'))
    return c.body(null, 204)
  })

  // Ruling R5: category names are not sensitive; link sessions show the ticket's category.
  // The default assignee is a staff user id: only staff see it here.
  api.get('/categories', requireAuth(deps, allowScoped()), async (c) => {
    const list = await listCategories(deps.db, { activeOnly: true })
    const role = c.get('role')
    if (role === 'agent' || role === 'admin') return c.json(list)
    return c.json(list.map(({ defaultAssigneeId: _, ...rest }) => rest))
  })
}
