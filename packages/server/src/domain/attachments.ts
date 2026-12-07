import type { AttachmentDto, AttachmentMime } from '@sub2api-ticket/shared'
import { type CompiledQuery, type Selectable, sql } from 'kysely'
import { chunks } from '../db/chunks'
import type { AttachmentsTable, Db } from '../db/schema'
import type { AppDeps } from '../deps'
import { AppError } from '../errors'
import { uuidv7 } from '../ids'
import {
  assertSaneDimensions,
  ImageCorruptError,
  inspectImage,
  stripMetadata,
} from '../media/image'
import { signFileUrl, verifyFileUrl } from '../security/file-url'
import { assertAttachmentKey, isAttachmentKey } from '../storage/types'
import { getLimits } from './limits'
import { getLinkAccess } from './links'
import { consumeQuota, refundQuota } from './rate-limit'
import { getAttachmentSettings } from './settings'
import type { UserRow } from './users'

type AttachmentRow = Selectable<AttachmentsTable>

const DAY_MS = 24 * 3600 * 1000
const MAX_FILENAME_CODE_POINTS = 200

/** Bidirectional embedding/override/isolate controls (U+202A–U+202E, U+2066–U+2069): they can make
 *  `exe.png` display as something else, so they are dropped like other control characters. */
const isBidiControl = (cp: number) =>
  (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)

/** Header value -> safe display name: decoded, path-free, control-free (bidi controls included),
 *  at most 200 code points. */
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
      return cp > 0x1f && (cp < 0x7f || cp > 0x9f) && !isBidiControl(cp)
    })
    .join('')
    .trim()
  name = Array.from(name).slice(0, MAX_FILENAME_CODE_POINTS).join('')
  return name === '' ? null : name
}

/**
 * `generation` is the link generation the URL is signed for: the caller reads it once per request
 * (`getLinkAccess`) and passes it to every attachment, so a list costs one settings read, not one
 * per image. No URL (`url` and `expiresAt` null) when it is null (unreadable `links` row: fail
 * closed) or when the retention policy has deleted the file (`purgedAt`).
 */
export async function toAttachmentDto(
  deps: AppDeps,
  row: AttachmentRow,
  generation: number | null,
): Promise<AttachmentDto> {
  const purgedAt = row.purgedAt === null || row.purgedAt === undefined ? null : Number(row.purgedAt)
  const { url, expiresAt } =
    generation === null || purgedAt !== null
      ? { url: null, expiresAt: null }
      : await signFileUrl(deps.env.APP_SECRET, row.id, deps.now(), generation)
  return {
    id: row.id,
    mime: row.mime as AttachmentMime,
    size: Number(row.size),
    width: row.width,
    height: row.height,
    filename: row.filename,
    url,
    expiresAt,
    purgedAt,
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
    assertSaneDimensions(info)
    clean = stripMetadata(bytes, info.mime)
  } catch (err) {
    if (err instanceof ImageCorruptError) {
      throw new AppError(422, 'ATTACHMENT_CORRUPT', 'The image is corrupt')
    }
    throw err
  }

  const now = deps.now()
  const size = clean.byteLength
  const countKey = `upload-count:${uploader.id}`
  const bytesKey = `upload-bytes:${uploader.id}`
  // Check-before-add: a rejected or failed upload must not use up the daily quota.
  const { uploadsPerDay } = await getLimits(deps)
  const counted = await consumeQuota(deps.db, countKey, uploadsPerDay, DAY_MS, now)
  if (!counted) {
    throw new AppError(429, 'RATE_LIMITED', 'Too many requests, please try again later')
  }
  const refundCount = () => refundQuota(deps.db, countKey, counted.windowStart, 1)
  let charged: { windowStart: number } | null
  try {
    charged = await consumeQuota(deps.db, bytesKey, settings.dailyBytesPerUser, DAY_MS, now, size)
  } catch (err) {
    await refundCount().catch(() => {})
    throw err
  }
  if (!charged) {
    try {
      await refundCount()
    } catch (err) {
      deps.logger.warn('upload count refund failed', { err })
    }
    throw new AppError(429, 'UPLOAD_QUOTA_EXCEEDED', 'Daily upload quota exceeded')
  }
  const bytesWindow = charged.windowStart
  const refund = async () => {
    try {
      await refundCount()
      await refundQuota(deps.db, bytesKey, bytesWindow, size)
    } catch (err) {
      deps.logger.error('upload quota refund failed', { err })
    }
  }

  const d = new Date(now)
  const storageKey = `att/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}`
  assertAttachmentKey(storageKey)
  try {
    await deps.storage.put(storageKey, clean, info.mime)
  } catch (err) {
    deps.logger.error('attachment storage put failed', { err })
    await refund()
    throw new AppError(503, 'STORAGE_UNAVAILABLE', 'File storage is unavailable')
  }

  let row: AttachmentRow
  try {
    row = await deps.db
      .insertInto('attachments')
      .values({
        id: uuidv7(),
        uploaderId: uploader.id,
        ticketId: null,
        messageId: null,
        storageKey,
        mime: info.mime,
        size,
        width: info.width,
        height: info.height,
        filename: sanitizeFilename(filename),
        createdAt: now,
        linkedAt: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
  } catch (err) {
    await deps.storage.delete(storageKey).catch((e) => {
      deps.logger.error('orphan attachment cleanup failed', { err: e, storageKey })
    })
    await refund()
    throw err
  }
  return toAttachmentDto(deps, row, (await getLinkAccess(deps)).generation)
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
  if (!isAttachmentKey(row.storageKey)) {
    deps.logger.error('attachment row has a non-attachment storage key', {
      attachmentId: row.id,
      storageKey: row.storageKey,
    })
    return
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
  q: { exp: string; sig: string; g: string },
  method: 'GET' | 'HEAD',
): Promise<Response> {
  // The link generation is read only once the URL's MAC has verified: junk costs no query.
  const check = await verifyFileUrl(
    deps.env.APP_SECRET,
    id,
    q,
    deps.now(),
    async () => (await getLinkAccess(deps)).generation,
  )
  if (check === 'invalid') throw new AppError(403, 'FILE_LINK_INVALID', 'File link is invalid')
  if (check === 'expired') throw new AppError(403, 'FILE_LINK_EXPIRED', 'File link has expired')
  const found = await deps.db
    .selectFrom('attachments')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst()
  // Deleted by the retention policy: the row stays, the file is gone.
  const row = found && found.purgedAt === null ? found : undefined
  if (row && !isAttachmentKey(row.storageKey)) {
    deps.logger.error('attachment row has a non-attachment storage key', {
      attachmentId: row.id,
      storageKey: row.storageKey,
    })
  }
  const obj = row && isAttachmentKey(row.storageKey) ? await deps.storage.get(row.storageKey) : null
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

/**
 * Checks that every id is an unlinked upload of `uploaderId`. Not-found, not-own and already-linked
 * are one code on purpose, so ids of other users cannot be probed. `ids` must be de-duplicated.
 */
export async function validateAttachmentIds(
  deps: AppDeps,
  uploaderId: string,
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return
  const { maxPerMessage } = await getAttachmentSettings(deps.db)
  if (ids.length > maxPerMessage) {
    throw new AppError(
      422,
      'TOO_MANY_ATTACHMENTS',
      `At most ${maxPerMessage} attachments per message`,
    )
  }
  const found = await deps.db
    .selectFrom('attachments')
    .select('id')
    .where('id', 'in', ids)
    .where('uploaderId', '=', uploaderId)
    .where('messageId', 'is', null)
    .execute()
  if (found.length !== ids.length) {
    throw new AppError(422, 'ATTACHMENT_INVALID', 'One or more attachments are invalid')
  }
}

/**
 * Links unlinked uploads to a message. Must run in the write batch after the message insert: the
 * EXISTS guard makes it a no-op when a guarded message insert lost its race. At most 20 ids
 * (schema cap) plus a handful of parameters stays under D1's 100-parameter limit.
 */
export function linkAttachmentsQuery(
  db: Db,
  p: { ids: string[]; uploaderId: string; ticketId: string; messageId: string; now: number },
): CompiledQuery {
  return db
    .updateTable('attachments')
    .set({ messageId: p.messageId, ticketId: p.ticketId, linkedAt: p.now })
    .where('id', 'in', p.ids)
    .where('uploaderId', '=', p.uploaderId)
    .where('messageId', 'is', null)
    .where(sql<boolean>`exists (select 1 from messages where id = ${p.messageId})`)
    .compile()
}

/** Attachments grouped by message id, oldest upload first, each with a freshly signed URL. */
export async function attachmentsByMessage(
  deps: AppDeps,
  messageIds: string[],
): Promise<Map<string, AttachmentDto[]>> {
  const out = new Map<string, AttachmentDto[]>()
  const parts = await Promise.all(
    chunks([...new Set(messageIds)]).map((part) =>
      deps.db
        .selectFrom('attachments')
        .selectAll()
        .where('messageId', 'in', part)
        .orderBy('createdAt', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    ),
  )
  const rows = parts.flat()
  if (rows.length === 0) return out
  // One settings read for the whole list (not one per image); signing is independent per
  // attachment, so all URLs of a response are signed in parallel.
  const { generation } = await getLinkAccess(deps)
  const dtos = await Promise.all(rows.map((row) => toAttachmentDto(deps, row, generation)))
  rows.forEach((row, i) => {
    const list = out.get(row.messageId as string) ?? []
    list.push(dtos[i] as AttachmentDto)
    out.set(row.messageId as string, list)
  })
  return out
}

const ORPHAN_TTL_MS = 48 * 3600 * 1000
const PURGE_BATCH = 200

/** Deletes uploads never linked to a message after the TTL. The row is claimed first (guarded
 * delete), so an attachment linked meanwhile is skipped and its object is never touched. When the
 * store is unusable (`check()` throws) the run does nothing: claiming rows then would leave their
 * files behind for good (`storageDown: 1`). */
export async function purgeOrphanAttachments(
  deps: AppDeps,
  opts: { olderThanMs?: number; batch?: number } = {},
  hooks: { afterSelect?: () => Promise<void> } = {},
): Promise<{ deleted: number; failed: number; skipped: number; storageDown: number }> {
  try {
    await deps.storage.check()
  } catch (err) {
    deps.logger.warn('orphan attachment purge skipped: storage is unavailable', { err })
    return { deleted: 0, failed: 0, skipped: 0, storageDown: 1 }
  }
  const cutoff = deps.now() - (opts.olderThanMs ?? ORPHAN_TTL_MS)
  const rows = await deps.db
    .selectFrom('attachments')
    .select(['id', 'storageKey'])
    .where('messageId', 'is', null)
    .where('createdAt', '<', cutoff)
    .orderBy('createdAt', 'asc')
    .limit(opts.batch ?? PURGE_BATCH)
    .execute()
  await hooks.afterSelect?.()
  let deleted = 0
  let failed = 0
  let skipped = 0
  for (const r of rows) {
    try {
      const res = await deps.db
        .deleteFrom('attachments')
        .where('id', '=', r.id)
        .where('messageId', 'is', null)
        .executeTakeFirst()
      if (Number(res.numDeletedRows) === 0) {
        skipped++ // linked since the SELECT
        continue
      }
    } catch (err) {
      failed++
      deps.logger.warn('orphan attachment purge failed', { err, attachmentId: r.id })
      continue
    }
    // The row is already gone (it cannot block later batches); never touch a non-attachment key.
    if (!isAttachmentKey(r.storageKey)) {
      failed++
      deps.logger.warn('orphan attachment row has a non-attachment storage key', {
        attachmentId: r.id,
        storageKey: r.storageKey,
      })
      continue
    }
    try {
      await deps.storage.delete(r.storageKey)
      deleted++
    } catch (err) {
      failed++
      deps.logger.warn('orphan blob left after purge', { key: r.storageKey, err })
    }
  }
  return { deleted, failed, skipped, storageDown: 0 }
}
