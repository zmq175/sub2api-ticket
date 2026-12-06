import { z } from 'zod'

export const ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
export type AttachmentMime = (typeof ATTACHMENT_MIME_TYPES)[number]

export const MiB = 1024 * 1024
export const ATTACHMENT_MAX_BYTES_CEILING = 25 * MiB
export const ATTACHMENT_MAX_PER_MESSAGE_CEILING = 20

export const AttachmentSettings = z.object({
  maxBytes: z
    .number()
    .int()
    .min(100 * 1024)
    .max(ATTACHMENT_MAX_BYTES_CEILING)
    .default(10 * MiB),
  maxPerMessage: z.number().int().min(1).max(ATTACHMENT_MAX_PER_MESSAGE_CEILING).default(6),
  dailyBytesPerUser: z
    .number()
    .int()
    .min(1 * MiB)
    .max(10 * 1024 * MiB)
    .default(100 * MiB),
  clientCompression: z.boolean().default(true),
})
export type AttachmentSettings = z.infer<typeof AttachmentSettings>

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
  /** Relative path: /api/files/{id}?exp={ms}&sig={base64url} */
  url: string
  /** Equals `exp` in the url. */
  expiresAt: number
}
