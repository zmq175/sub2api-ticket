import { expect, test } from 'vitest'
import {
  AttachmentSettings,
  AttachmentSettingsPut,
  attachmentIdsSchema,
  MiB,
  ReplyBody,
} from '../src/index'

const id = '0190a5c0-0000-7000-8000-000000000001'

test('ReplyBody allows empty body only with attachments', () => {
  expect(ReplyBody.safeParse({ body: '' }).success).toBe(false)
  expect(ReplyBody.safeParse({ body: '', attachmentIds: [] }).success).toBe(false)
  expect(ReplyBody.safeParse({ body: '', attachmentIds: [id] }).success).toBe(true)
  expect(ReplyBody.safeParse({ body: 'hi' }).success).toBe(true)
  expect(ReplyBody.safeParse({ body: 'x'.repeat(20001), attachmentIds: [id] }).success).toBe(false)
})

test('attachmentIds rejects non-uuid and more than 20', () => {
  expect(attachmentIdsSchema.parse(undefined)).toEqual([])
  expect(attachmentIdsSchema.safeParse(['nope']).success).toBe(false)
  expect(attachmentIdsSchema.safeParse(Array(20).fill(id)).success).toBe(true)
  expect(attachmentIdsSchema.safeParse(Array(21).fill(id)).success).toBe(false)
})

test('AttachmentSettings defaults and bounds', () => {
  expect(AttachmentSettings.parse({})).toEqual({
    maxBytes: 10 * MiB,
    maxPerMessage: 6,
    dailyBytesPerUser: 100 * MiB,
    clientCompression: true,
  })
  expect(AttachmentSettings.safeParse({ maxBytes: 25 * MiB }).success).toBe(true)
  expect(AttachmentSettings.safeParse({ maxBytes: 25 * MiB + 1 }).success).toBe(false)
  expect(AttachmentSettings.safeParse({ maxBytes: 100 * 1024 - 1 }).success).toBe(false)
  expect(AttachmentSettings.safeParse({ maxPerMessage: 21 }).success).toBe(false)
  expect(AttachmentSettings.safeParse({ maxPerMessage: 0 }).success).toBe(false)
  expect(AttachmentSettings.safeParse({ dailyBytesPerUser: MiB - 1 }).success).toBe(false)
  expect(AttachmentSettings.safeParse({ dailyBytesPerUser: 10 * 1024 * MiB + 1 }).success).toBe(
    false,
  )
})

test('AttachmentSettingsPut is strict: all fields, no defaults, no unknown keys', () => {
  const full = {
    maxBytes: 10 * MiB,
    maxPerMessage: 6,
    dailyBytesPerUser: 100 * MiB,
    clientCompression: true,
  }
  expect(AttachmentSettingsPut.parse(full)).toEqual(full)
  expect(AttachmentSettingsPut.safeParse({}).success).toBe(false)
  expect(AttachmentSettingsPut.safeParse({ ...full, clientCompression: undefined }).success).toBe(
    false,
  )
  expect(AttachmentSettingsPut.safeParse({ ...full, x: 1 }).success).toBe(false)
  expect(AttachmentSettingsPut.safeParse({ ...full, maxBytes: 25 * MiB + 1 }).success).toBe(false)
  expect(AttachmentSettings.parse({})).toEqual(full)
})
