import { CreateBackupBody, type DownloadLinkDto } from '@sub2api-ticket/shared'
import type { Context, Hono } from 'hono'
import { type AuthEnv, requireAuth, requireRole } from '../auth/middleware'
import {
  type BackupRow,
  backupFileName,
  createBackupJob,
  listBackups,
  markDeleting,
  openBackupStream,
  toBackupDto,
} from '../backup/job'
import type { AppDeps } from '../deps'
import { writeAudit } from '../domain/audit'
import { getUserById, resolveRole } from '../domain/users'
import { AppError } from '../errors'
import { signBackupUrl, verifyBackupUrl } from '../security/backup-url'

const notFound = () => new AppError(404, 'BACKUP_NOT_FOUND', 'Backup not found')
const notReady = () => new AppError(409, 'BACKUP_NOT_READY', 'The backup is not finished')
const linkInvalid = () =>
  new AppError(403, 'DOWNLOAD_LINK_INVALID', 'The download link is invalid or has expired')

async function findBackup(deps: AppDeps, id: string): Promise<BackupRow | undefined> {
  return await deps.db.selectFrom('backups').selectAll().where('id', '=', id).executeTakeFirst()
}

/**
 * Admin backup jobs (`/admin/backups`, all admin-only, no link sessions) and the signed download
 * (`/backup-download/:id`, no session: the browser navigates to it). The job functions audit
 * `backup.create` and `backup.delete` themselves; only the download link is audited here.
 */
export function registerBackupRoutes(api: Hono, deps: AppDeps): void {
  const auth = requireAuth(deps)
  const admin = requireRole('admin')
  const a = api as unknown as Hono<AuthEnv>

  a.get('/admin/backups', auth, admin, async (c) => c.json({ items: await listBackups(deps) }))

  a.post('/admin/backups', auth, admin, async (c) => {
    const text = await c.req.text()
    const body = CreateBackupBody.parse(text.trim() === '' ? {} : JSON.parse(text))
    const user = c.get('user')
    const row = await createBackupJob(deps, {
      trigger: 'manual',
      includeAttachments: body.includeAttachments ?? false,
      createdBy: user.id,
    })
    return c.json(toBackupDto(row, new Map([[user.id, user.username]])), 202)
  })

  a.delete('/admin/backups/:id', auth, admin, async (c) => {
    await markDeleting(deps, c.get('user').id, c.req.param('id'))
    return c.json({ ok: true }, 202)
  })

  a.post('/admin/backups/:id/download-link', auth, admin, async (c) => {
    const row = await findBackup(deps, c.req.param('id'))
    if (!row) throw notFound()
    if (row.status !== 'done') throw notReady()
    const actorId = c.get('user').id
    const now = deps.now()
    const link: DownloadLinkDto = await signBackupUrl(deps.env.APP_SECRET, row.id, actorId, now)
    await writeAudit(
      deps.db,
      { actorId, action: 'backup.download', targetType: 'backup', targetId: row.id },
      now,
    )
    c.header('Cache-Control', 'no-store')
    return c.json(link)
  })

  // A top-level browser navigation: errors are a small page, not JSON. Hono answers HEAD with the
  // GET route (the request keeps its HEAD method).
  api.get('/backup-download/:id', async (c) => {
    try {
      return await serveBackup(deps, c)
    } catch (err) {
      return downloadErrorPage(deps, c, err)
    }
  })
}

/**
 * Three D1 queries at most: the link's user, its team role (not for sub2api admins), the backup.
 * The user must still be an active admin; a link of a deleted (`deleting`) backup is dead at once.
 */
async function serveBackup(deps: AppDeps, c: Context): Promise<Response> {
  const id = c.req.param('id') ?? ''
  const userId = c.req.query('u') ?? ''
  const ok = await verifyBackupUrl(
    deps.env.APP_SECRET,
    id,
    userId,
    c.req.query('exp') ?? '',
    c.req.query('sig') ?? '',
    deps.now(),
  )
  if (!ok) throw linkInvalid()
  const user = await getUserById(deps.db, userId)
  if (user?.status !== 'active') throw linkInvalid()
  if ((await resolveRole(deps.db, user, deps.env.BOOTSTRAP_ADMIN_EMAILS)) !== 'admin') {
    throw linkInvalid()
  }
  const row = await findBackup(deps, id)
  if (!row || row.status === 'deleting') throw notFound()
  if (row.status !== 'done') throw notReady()

  const headers: Record<string, string> = {
    'Content-Type': 'application/gzip',
    'Content-Disposition': `attachment; filename="${backupFileName(row)}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }
  if (c.req.method === 'HEAD') {
    // The same headers without touching storage (nothing would read the stream).
    headers['Content-Length'] = String(row.sizeBytes)
    return new Response(null, { status: 200, headers })
  }
  const stream = await openBackupStream(deps, row)
  if (typeof FixedLengthStream !== 'undefined') {
    // Workers drop a hand-set Content-Length on a streamed body; a FixedLengthStream sends it.
    const fixed = new FixedLengthStream(row.sizeBytes)
    stream.pipeTo(fixed.writable).catch((err) => {
      // A missing segment is logged by openBackupStream; this also covers a client that left.
      deps.logger.warn('backup download ended early', { backupId: row.id, err })
    })
    return new Response(fixed.readable, { status: 200, headers })
  }
  headers['Content-Length'] = String(row.sizeBytes)
  return new Response(stream, { status: 200, headers })
}

// ---------------------------------------------------------------------------------------------
// Download error page
// ---------------------------------------------------------------------------------------------

type Locale = 'zh' | 'en'

const PAGE_TEXT: Record<Locale, { lang: string; title: string; back: string; code: string }> = {
  zh: { lang: 'zh-CN', title: '无法下载备份', back: '返回备份管理', code: '错误码' },
  en: {
    lang: 'en',
    title: 'The backup cannot be downloaded',
    back: 'Back to backups',
    code: 'Error code',
  },
}

const ERROR_TEXT: Record<string, Record<Locale, string>> = {
  DOWNLOAD_LINK_INVALID: {
    zh: '下载链接无效或已过期，请回到备份管理页面重新下载。',
    en: 'The download link is invalid or has expired. Go back to the backups page and download again.',
  },
  BACKUP_NOT_FOUND: {
    zh: '备份不存在或已被删除。',
    en: 'The backup does not exist or has been deleted.',
  },
  BACKUP_NOT_READY: {
    zh: '该备份尚未完成，暂时不能下载。',
    en: 'This backup is not finished yet and cannot be downloaded.',
  },
  STORAGE_UNAVAILABLE: {
    zh: '暂时无法从存储中读取备份文件，请稍后重试。',
    en: 'The backup file cannot be read from storage right now. Please try again later.',
  },
  INTERNAL: {
    zh: '下载失败，请稍后重试。',
    en: 'The download failed. Please try again later.',
  },
}

/** The first of zh / en by Accept-Language preference; English when neither is listed. */
export function pickLocale(header: string | undefined): Locale {
  const prefs = (header ?? '')
    .split(',')
    .map((part, i) => {
      const [tag = '', ...params] = part.trim().split(';')
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='))
      return { tag: tag.trim().toLowerCase(), q: q ? Number(q.slice(2)) : 1, i }
    })
    .filter((p) => p.tag !== '' && p.q > 0)
    .sort((x, y) => y.q - x.q || x.i - y.i)
  for (const { tag } of prefs) {
    if (tag === 'zh' || tag.startsWith('zh-')) return 'zh'
    if (tag === 'en' || tag.startsWith('en-')) return 'en'
  }
  return 'en'
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)

/** Self-contained (no external resources), never cached; the message in both languages. */
function downloadErrorPage(deps: AppDeps, c: Context, err: unknown): Response {
  let status = 500
  let code = 'INTERNAL'
  if (err instanceof AppError && ERROR_TEXT[err.code]) {
    status = err.status
    code = err.code
  } else {
    deps.logger.error('backup download failed', { err })
  }
  const locale = pickLocale(c.req.header('accept-language'))
  const other: Locale = locale === 'zh' ? 'en' : 'zh'
  const t = PAGE_TEXT[locale]
  const msg = ERROR_TEXT[code] as Record<Locale, string>
  const html = `<!doctype html>
<html lang="${t.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(t.title)}</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f7f9;color:#1f2933}
main{max-width:32rem;margin:12vh auto;padding:2rem;background:#fff;border:1px solid #e4e7eb;border-radius:.75rem}
h1{font-size:1.25rem;margin:0 0 1rem}
p{line-height:1.6;margin:0 0 .75rem}
.alt{color:#616e7c;font-size:.875rem}
code{background:#f0f2f5;padding:.1rem .35rem;border-radius:.25rem}
a{display:inline-block;margin-top:.75rem;color:#2563eb}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(t.title)}</h1>
<p>${escapeHtml(msg[locale])}</p>
<p class="alt" lang="${PAGE_TEXT[other].lang}">${escapeHtml(msg[other])}</p>
<p class="alt">${escapeHtml(t.code)}: <code>${escapeHtml(code)}</code></p>
<a href="/admin/backups">${escapeHtml(t.back)}</a>
</main>
</body>
</html>
`
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // Shown inside sub2api's iframe like the rest of the app: the same frame-ancestors.
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${new URL(deps.env.SUB2API_BASE_URL).origin}`,
      'Cache-Control': 'no-store',
    },
  })
}
