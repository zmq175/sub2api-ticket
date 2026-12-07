import { GeneralSettings, LimitsSettings, WorkspaceSettings } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { type AuthEnv, requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import {
  decodeLogo,
  deleteLogo,
  getGeneralSettings,
  putGeneralSettings,
  putLogo,
  toGeneralDto,
} from '../domain/general-settings'
import { getLimits, putLimits, toLimitsDto } from '../domain/limits'
import { getWorkspaceSettings, putWorkspaceSettings } from '../domain/workspace-settings'

/** Does an `If-None-Match` header match `etag` (weak comparison, `*` included)? */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false
  return header
    .split(',')
    .map((t) => t.trim().replace(/^W\//, ''))
    .some((t) => t === '*' || t === etag)
}

/** Admin settings pages (`/admin/settings/*`) and the public logo they manage. */
export function registerAdminSettingsRoutes(api: Hono, deps: AppDeps): void {
  const auth = requireAuth(deps)
  const admin = requireRole('admin')
  const a = api as unknown as Hono<AuthEnv>

  a.get('/admin/settings/general', auth, admin, async (c) =>
    c.json(toGeneralDto(await getGeneralSettings(deps), deps.env)),
  )
  a.put('/admin/settings/general', auth, admin, async (c) => {
    const body = GeneralSettings.parse(await c.req.json())
    return c.json(await putGeneralSettings(deps, c.get('user').id, body))
  })
  // Raw image bytes; the global 128 KiB body limit applies, the 100 KB logo limit is checked inside.
  a.put('/admin/settings/general/logo', auth, admin, async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    return c.json(await putLogo(deps, c.get('user').id, bytes, c.req.header('content-type') ?? ''))
  })
  a.delete('/admin/settings/general/logo', auth, admin, async (c) =>
    c.json(await deleteLogo(deps, c.get('user').id)),
  )

  a.get('/admin/settings/limits', auth, admin, async (c) =>
    c.json(toLimitsDto(await getLimits(deps))),
  )
  a.put('/admin/settings/limits', auth, admin, async (c) => {
    const body = LimitsSettings.parse(await c.req.json())
    return c.json(await putLimits(deps, c.get('user').id, body))
  })

  a.get('/admin/settings/workspace', auth, admin, async (c) =>
    c.json(await getWorkspaceSettings(deps)),
  )
  a.put('/admin/settings/workspace', auth, admin, async (c) => {
    const body = WorkspaceSettings.parse(await c.req.json())
    return c.json(await putWorkspaceSettings(deps, c.get('user').id, body))
  })

  // Anonymous: the site logo (linked from /public/site as `logoUrl` with a `?v=` cache buster).
  api.get('/public/logo', async (c) => {
    const { logo } = await getGeneralSettings(deps)
    if (!logo) return c.json({ error: { code: 'NOT_FOUND', message: 'No logo' } }, 404)
    const img = await decodeLogo(logo)
    const etag = `"${img.hash}"`
    const headers = { ETag: etag, 'Cache-Control': 'public, max-age=3600' }
    if (etagMatches(c.req.header('if-none-match'), etag)) return c.body(null, 304, headers)
    return c.body(img.bytes as Uint8Array<ArrayBuffer>, 200, {
      ...headers,
      'Content-Type': img.mime,
    })
  })
}
