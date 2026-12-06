import { EmailSettingsPut, NotificationSettings } from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import {
  getEmailSettings,
  getNotificationSettings,
  putEmailSettings,
  putNotificationSettings,
  toEmailSettingsDto,
} from '../domain/email-settings'

export function registerEmailRoutes(api: Hono, deps: AppDeps): void {
  const auth = requireAuth(deps)
  const admin = requireRole('admin')

  api.get('/admin/email/settings', auth, admin, async (c) =>
    c.json(toEmailSettingsDto(await getEmailSettings(deps), deps.mailCapabilities)),
  )
  api.put('/admin/email/settings', auth, admin, async (c) => {
    const body = EmailSettingsPut.parse(await c.req.json())
    return c.json(await putEmailSettings(deps, c.get('user').id, body))
  })

  api.get('/admin/email/notifications', auth, admin, async (c) =>
    c.json(await getNotificationSettings(deps)),
  )
  api.put('/admin/email/notifications', auth, admin, async (c) => {
    const body = NotificationSettings.parse(await c.req.json())
    return c.json(await putNotificationSettings(deps, c.get('user').id, body))
  })
}
