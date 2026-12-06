import {
  EmailSettingsPut,
  type Locale,
  NotificationSettings,
  type TemplateKind,
  TemplatePut,
} from '@sub2api-ticket/shared'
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
import { AppError } from '../errors'
import {
  isLocale,
  isTemplateKind,
  listTemplates,
  putTemplate,
  renderTemplate,
  resetTemplate,
  sampleVars,
  validateTemplate,
} from '../mail/templates'

function parseTarget(kind: string, locale: string): { kind: TemplateKind; locale: Locale } {
  if (!isTemplateKind(kind) || !isLocale(locale)) {
    throw new AppError(404, 'NOT_FOUND', 'Template not found')
  }
  return { kind, locale }
}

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

  api.get('/admin/email/templates', auth, admin, async (c) => c.json(await listTemplates(deps.db)))
  api.put('/admin/email/templates/:kind/:locale', auth, admin, async (c) => {
    const t = parseTarget(c.req.param('kind'), c.req.param('locale'))
    const body = TemplatePut.parse(await c.req.json())
    return c.json(await putTemplate(deps, c.get('user').id, t.kind, t.locale, body))
  })
  api.delete('/admin/email/templates/:kind/:locale', auth, admin, async (c) => {
    const t = parseTarget(c.req.param('kind'), c.req.param('locale'))
    return c.json(await resetTemplate(deps, c.get('user').id, t.kind, t.locale))
  })
  api.post('/admin/email/templates/:kind/:locale/preview', auth, admin, async (c) => {
    const t = parseTarget(c.req.param('kind'), c.req.param('locale'))
    const body = TemplatePut.parse(await c.req.json())
    validateTemplate(body, t.kind)
    return c.json(
      renderTemplate(body, sampleVars(t.kind, t.locale), { kind: t.kind, locale: t.locale }),
    )
  })
}
