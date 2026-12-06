import type { AttachmentDto, AttachmentMime } from '@sub2api-ticket/shared'
import type { Selectable } from 'kysely'
import type { AttachmentsTable } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import { ImageCorruptError, inspectImage, stripMetadata } from '../media/image'
import { signFileUrl, verifyFileUrl } from '../security/file-url'
import { checkRateLimit } from './rate-limit'
import { getAttachmentSettings } from './settings'
import type { UserRow } from './users'

type AttachmentRow = Selectable<AttachmentsTable>

const DAY_MS = 24 * 3600 * 1000
const MAX_UPLOADS_PER_DAY = 300
const MAX_FILENAME_CODE_POINTS = 200

/** Header value -> safe display name: decoded, path-free, control-free, at most 200 code points. */
export function sanitizeFilename(raw: string | null): string | null {
  if (raw === null) return null
  let name: string
  try {
    name = decodeURIComponent(raw)
  } catch {
    return null
  }
  name = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1)
  name = Array.from(name)
    .filter((ch) => {
      const cp = ch.codePointAt(0) as number
      return cp > 0x1f && (cp < 0x7f || cp > 0x9f)
    })
    .join('')
    .trim()
  name = Array.from(name).slice(0, MAX_FILENAME_CODE_POINTS).join('')
  return name === '' ? null : name
}

export async function toAttachmentDto(deps: AppDeps, row: AttachmentRow): Promise<AttachmentDto> {
  const { url, expiresAt } = await signFileUrl(deps.env.APP_SECRET, row.id, deps.now())
  return {
    id: row.id,
    mime: row.mime as AttachmentMime,
    size: Number(row.size),
    width: row.width,
    height: row.height,
    filename: row.filename,
    url,
    expiresAt,
  }
}

export async function uploadAttachment(
  deps: AppDeps,
  uploader: UserRow,
  bytes: Uint8Array,
  filename: string | null,
): Promise<AttachmentDto> {
  const settings = await getAttachmentSettings(deps.db)
  if (bytes.byteLength === 0) throw new AppError(400, 'ATTACHMENT_EMPTY', 'The file is empty')
  if (bytes.byteLength > settings.maxBytes) {
    throw new AppError(413, 'ATTACHMENT_TOO_LARGE', 'The file is too large')
  }
  const info = inspectImage(bytes)
  if (!info) {
    throw new AppError(
      415,
      'ATTACHMENT_TYPE_UNSUPPORTED',
      'Only PNG, JPEG, WebP and GIF images are supported',
    )
  }
  let clean: Uint8Array
  try {
    clean = stripMetadata(bytes, info.mime)
  } catch (err) {
    if (err instanceof ImageCorruptError) {
      throw new AppError(422, 'ATTACHMENT_CORRUPT', 'The image is corrupt')
    }
    throw err
  }

  const now = deps.now()
  await checkRateLimit(
    deps.db,
    deps.dialect,
    `upload-count:${uploader.id}`,
    MAX_UPLOADS_PER_DAY,
    DAY_MS,
    now,
  )
  try {
    await checkRateLimit(
      deps.db,
      deps.dialect,
      `upload-bytes:${uploader.id}`,
      settings.dailyBytesPerUser,
      DAY_MS,
      now,
      clean.byteLength,
    )
  } catch (err) {
    if (err instanceof AppError && err.code === 'RATE_LIMITED') {
      throw new AppError(429, 'UPLOAD_QUOTA_EXCEEDED', 'Daily upload quota exceeded')
    }
    throw err
  }

  const d = new Date(now)
  const storageKey = `att/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}`
  try {
    await deps.storage.put(storageKey, clean, info.mime)
  } catch (err) {
    deps.logger.error('attachment storage put failed', { err })
    throw new AppError(503, 'STORAGE_UNAVAILABLE', 'File storage is unavailable')
  }

  try {
    const row = await deps.db
      .insertInto('attachments')
      .values({
        id: uuidv7(),
        uploaderId: uploader.id,
        ticketId: null,
        messageId: null,
        storageKey,
        mime: info.mime,
        size: clean.byteLength,
        width: info.width,
        height: info.height,
        filename: sanitizeFilename(filename),
        createdAt: now,
        linkedAt: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    return await toAttachmentDto(deps, row)
  } catch (err) {
    await deps.storage.delete(storageKey).catch((e) => {
      deps.logger.error('orphan attachment cleanup failed', { err: e, storageKey })
    })
    throw err
  }
}

export async function deleteAttachment(deps: AppDeps, user: UserRow, id: string): Promise<void> {
  const row = await deps.db
    .selectFrom('attachments')
    .selectAll()
    .where('id', '=', id)
    .where('uploaderId', '=', user.id)
    .executeTakeFirst()
  if (!row) throw new AppError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found')
  if (row.messageId !== null)
    throw new AppError(409, 'ATTACHMENT_IN_USE', 'Attachment is already in use')
  // Guarded delete: a concurrent link between the read and here must win.
  const res = await deps.db
    .deleteFrom('attachments')
    .where('id', '=', id)
    .where('messageId', 'is', null)
    .executeTakeFirst()
  if (Number(res.numDeletedRows) === 0) {
    throw new AppError(409, 'ATTACHMENT_IN_USE', 'Attachment is already in use')
  }
  try {
    await deps.storage.delete(row.storageKey)
  } catch (err) {
    deps.logger.error('attachment object delete failed', { err, storageKey: row.storageKey })
  }
}

function contentDisposition(filename: string | null): string {
  if (filename === null) return 'inline'
  const enc = encodeURIComponent(filename).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `inline; filename*=UTF-8''${enc}`
}

export async function serveFile(
  deps: AppDeps,
  id: string,
  exp: string,
  sig: string,
  method: 'GET' | 'HEAD',
): Promise<Response> {
  const check = await verifyFileUrl(deps.env.APP_SECRET, id, exp, sig, deps.now())
  if (check === 'invalid') throw new AppError(403, 'FILE_LINK_INVALID', 'File link is invalid')
  if (check === 'expired') throw new AppError(403, 'FILE_LINK_EXPIRED', 'File link has expired')
  const row = await deps.db
    .selectFrom('attachments')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst()
  const obj = row ? await deps.storage.get(row.storageKey) : null
  if (!row || !obj) throw new AppError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found')
  const headers = {
    'Content-Type': row.mime,
    'Content-Length': String(obj.size),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, max-age=600',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Disposition': contentDisposition(row.filename),
  }
  if (method === 'HEAD') {
    await obj.body.cancel().catch(() => {})
    return new Response(null, { status: 200, headers })
  }
  return new Response(obj.body, { status: 200, headers })
}
