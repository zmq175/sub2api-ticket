import { z } from 'zod'

export const ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export type AttachmentMime = (typeof ATTACHMENT_MIME_TYPES)[number]

export const MiB = 1024 * 1024
export const ATTACHMENT_MAX_BYTES_CEILING = 25 * MiB
export const ATTACHMENT_MAX_PER_MESSAGE_CEILING = 20

const settingsFields = {
  maxBytes: z
    .number()
    .int()
    .min(100 * 1024)
    .max(ATTACHMENT_MAX_BYTES_CEILING),
  maxPerMessage: z.number().int().min(1).max(ATTACHMENT_MAX_PER_MESSAGE_CEILING),
  dailyBytesPerUser: z
    .number()
    .int()
    .min(1 * MiB)
    .max(10 * 1024 * MiB),
  clientCompression: z.boolean(),
}

/** Stored settings: a missing field (old or partial row) falls back to its default. */
export const AttachmentSettings = z.object({
  maxBytes: settingsFields.maxBytes.default(10 * MiB),
  maxPerMessage: settingsFields.maxPerMessage.default(6),
  dailyBytesPerUser: settingsFields.dailyBytesPerUser.default(100 * MiB),
  clientCompression: settingsFields.clientCompression.default(true),
})
export type AttachmentSettings = z.infer<typeof AttachmentSettings>

/** PUT /api/admin/settings/attachments body: the complete object, no defaults, no unknown keys. */
export const AttachmentSettingsPut = z.strictObject(settingsFields)

export const attachmentIdsSchema = z
  .array(z.uuid())
  .max(ATTACHMENT_MAX_PER_MESSAGE_CEILING)
  .default([])

/** Response of GET /api/attachments/config. */
export interface AttachmentConfig {
  maxBytes: number
  maxPerMessage: number
  clientCompression: boolean
  mimeTypes: AttachmentMime[]
}

export interface AttachmentDto {
  id: string
  mime: AttachmentMime
  size: number
  width: number | null
  height: number | null
  filename: string | null
  /** Relative path: /api/files/{id}?exp={ms}&sig={base64url}; null once purged by retention. */
  url: string | null
  /** Equals `exp` in the url; null once purged. */
  expiresAt: number | null
  /** When the retention policy deleted the file, or null. */
  purgedAt: number | null
}
