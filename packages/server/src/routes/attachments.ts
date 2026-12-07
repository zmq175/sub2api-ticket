import {
  ATTACHMENT_MAX_BYTES_CEILING,
  ATTACHMENT_MIME_TYPES,
  type AttachmentConfig,
  AttachmentSettingsPut,
} from '@sub2api-ticket/shared'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { allowScoped, requireAuth, requireRole } from '../auth/middleware'
import type { AppDeps } from '../deps'
import { deleteAttachment, serveFile, uploadAttachment } from '../domain/attachments'
import { getAttachmentSettings, putAttachmentSettings } from '../domain/settings'

export function registerAttachmentRoutes(api: Hono, deps: AppDeps): void {
  const auth = requireAuth(deps)
  // Link sessions may upload and reference their own attachments in a reply (see allowScoped).
  const scopedAuth = requireAuth(deps, allowScoped())
  const admin = requireRole('admin')

  api.get('/attachments/config', scopedAuth, async (c) => {
    const s = await getAttachmentSettings(deps.db)
    const body: AttachmentConfig = {
      maxBytes: s.maxBytes,
      maxPerMessage: s.maxPerMessage,
      clientCompression: s.clientCompression,
      mimeTypes: [...ATTACHMENT_MIME_TYPES],
    }
    return c.json(body)
  })

  // The global 128 KiB JSON limit skips this route (see app.ts); the hard ceiling applies instead.
  api.post(
    '/attachments',
    scopedAuth,
    bodyLimit({
      maxSize: ATTACHMENT_MAX_BYTES_CEILING,
      onError: (c) =>
        c.json({ error: { code: 'ATTACHMENT_TOO_LARGE', message: 'The file is too large' } }, 413),
    }),
    async (c) => {
      const bytes = new Uint8Array(await c.req.arrayBuffer())
      const dto = await uploadAttachment(
        deps,
        c.get('user'),
        bytes,
        c.req.header('x-filename') ?? null,
      )
      return c.json(dto, 201)
    },
  )

  api.delete('/attachments/:id', scopedAuth, async (c) => {
    await deleteAttachment(deps, c.get('user'), c.req.param('id'))
    return c.body(null, 204)
  })

  // Unauthenticated: access is the signed URL.
  api.on(['GET', 'HEAD'], '/files/:id', (c) =>
    serveFile(
      deps,
      c.req.param('id'),
      { exp: c.req.query('exp') ?? '', sig: c.req.query('sig') ?? '', g: c.req.query('g') ?? '' },
      c.req.method === 'HEAD' ? 'HEAD' : 'GET',
    ),
  )

  api.get('/admin/settings/attachments', auth, admin, async (c) =>
    c.json(await getAttachmentSettings(deps.db)),
  )
  api.put('/admin/settings/attachments', auth, admin, async (c) => {
    const body = AttachmentSettingsPut.parse(await c.req.json())
    return c.json(await putAttachmentSettings(deps, c.get('user'), body))
  })
}
