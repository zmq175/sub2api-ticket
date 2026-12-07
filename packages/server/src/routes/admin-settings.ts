import {
  AutomationSettings,
  BackupSettings,
  GeneralSettings,
  LimitsSettings,
  LOGO_MAX_BYTES,
  RetentionSettings,
  SlaSettings,
  UserContextSettings,
  WorkspaceSettings,
} from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { type AuthEnv, requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import { getBackupSettings, putBackupSettings } from '../domain/backup-settings'
import {
  decodeLogo,
  deleteLogo,
  getGeneralSettings,
  logoHashOf,
  putGeneralSettings,
  putLogo,
  toGeneralDto,
} from '../domain/general-settings'
import { getLimitsDto, putLimits } from '../domain/limits'
import { revokeLinks } from '../domain/links'
import { getRetentionSettings, putRetentionSettings } from '../domain/retention'
import {
  getAutomationSettings,
  getSlaSettings,
  putAutomationSettings,
  putSlaSettings,
} from '../domain/sla-settings'
import { getUserContextSettings, putUserContextSettings } from '../domain/user-context'
import { getWorkspaceSettings, putWorkspaceSettings } from '../domain/workspace-settings'
import { AppError } from '../errors'
import { checkSub2api } from '../integrations/sub2api'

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
  // Raw image bytes. Exempt from the global body limit (app.ts); this route's own cap answers 422.
  const logoLimit = bodyLimit({
    maxSize: LOGO_MAX_BYTES,
    onError: () => {
      throw new AppError(422, 'LOGO_INVALID', 'The logo must be at most 100 KB')
    },
  })
  a.put('/admin/settings/general/logo', auth, admin, logoLimit, async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    return c.json(await putLogo(deps, c.get('user').id, bytes, c.req.header('content-type') ?? ''))
  })
  a.delete('/admin/settings/general/logo', auth, admin, async (c) =>
    c.json(await deleteLogo(deps, c.get('user').id)),
  )
  a.post('/admin/settings/general/check-sub2api', auth, admin, async (c) =>
    c.json(await checkSub2api(deps)),
  )

  a.get('/admin/settings/limits', auth, admin, async (c) => c.json(await getLimitsDto(deps)))
  a.put('/admin/settings/limits', auth, admin, async (c) => {
    const body = LimitsSettings.parse(await c.req.json())
    return c.json(await putLimits(deps, c.get('user').id, body))
  })

  a.get('/admin/settings/sla', auth, admin, async (c) => c.json(await getSlaSettings(deps)))
  a.put('/admin/settings/sla', auth, admin, async (c) => {
    const body = SlaSettings.parse(await c.req.json())
    return c.json(await putSlaSettings(deps, c.get('user').id, body))
  })

  a.get('/admin/settings/automation', auth, admin, async (c) =>
    c.json(await getAutomationSettings(deps)),
  )
  a.put('/admin/settings/automation', auth, admin, async (c) => {
    const body = AutomationSettings.parse(await c.req.json())
    return c.json(await putAutomationSettings(deps, c.get('user').id, body))
  })

  a.get('/admin/settings/workspace', auth, admin, async (c) =>
    c.json(await getWorkspaceSettings(deps)),
  )
  a.put('/admin/settings/workspace', auth, admin, async (c) => {
    const body = WorkspaceSettings.parse(await c.req.json())
    return c.json(await putWorkspaceSettings(deps, c.get('user').id, body))
  })

  a.get('/admin/settings/user-context', auth, admin, async (c) =>
    c.json(await getUserContextSettings(deps)),
  )
  a.put('/admin/settings/user-context', auth, admin, async (c) => {
    const body = UserContextSettings.parse(await c.req.json())
    return c.json(await putUserContextSettings(deps, c.get('user').id, body))
  })

  a.get('/admin/settings/backup', auth, admin, async (c) => c.json(await getBackupSettings(deps)))
  a.put('/admin/settings/backup', auth, admin, async (c) => {
    const body = BackupSettings.parse(await c.req.json())
    return c.json(await putBackupSettings(deps, c.get('user').id, body))
  })

  a.get('/admin/settings/retention', auth, admin, async (c) =>
    c.json(await getRetentionSettings(deps)),
  )
  a.put('/admin/settings/retention', auth, admin, async (c) => {
    const body = RetentionSettings.parse(await c.req.json())
    return c.json(await putRetentionSettings(deps, c.get('user').id, body))
  })

  // Raises the link generation: every issued mail link and link session stops working at once.
  a.post('/admin/links/revoke', auth, admin, async (c) =>
    c.json(await revokeLinks(deps, c.get('user').id)),
  )

  // Anonymous: the site logo (linked from /public/site as `logoUrl` with a `?v=` cache buster).
  api.get('/public/logo', async (c) => {
    const g = await getGeneralSettings(deps)
    const hash = await logoHashOf(g)
    if (!g.logo || !hash) return c.json({ error: { code: 'NOT_FOUND', message: 'No logo' } }, 404)
    const etag = `"${hash}"`
    const headers = { ETag: etag, 'Cache-Control': 'public, max-age=3600' }
    if (etagMatches(c.req.header('if-none-match'), etag)) return c.body(null, 304, headers)
    const img = decodeLogo(g.logo)
    return c.body(img.bytes as Uint8Array<ArrayBuffer>, 200, {
      ...headers,
      'Content-Type': img.mime,
    })
  })
}
