import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import en from '../src/i18n/en'
import zh from '../src/i18n/zh-CN'

function flatten(o: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(o).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null
      ? flatten(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  )
}

describe('i18n', () => {
  it('zh-CN and en have identical keys', () => {
    expect(flatten(zh).sort()).toEqual(flatten(en).sort())
  })
})

describe('server error codes', () => {
  it('have messages for codes the API emits', () => {
    for (const code of [
      'VALIDATION_FAILED',
      'TICKET_CHANGED',
      'NETWORK_TIMEOUT',
      'RATE_LIMITED',
      'TICKET_CLOSED',
    ]) {
      expect(Object.keys(en.errors)).toContain(code)
      expect(Object.keys(zh.errors)).toContain(code)
    }
  })
})

describe('attachment error codes', () => {
  it.each([
    'ATTACHMENT_TOO_LARGE',
    'ATTACHMENT_EMPTY',
    'ATTACHMENT_TYPE_UNSUPPORTED',
    'ATTACHMENT_CORRUPT',
    'UPLOAD_QUOTA_EXCEEDED',
    'ATTACHMENT_INVALID',
    'TOO_MANY_ATTACHMENTS',
    'ATTACHMENT_NOT_FOUND',
    'ATTACHMENT_IN_USE',
    'FILE_LINK_INVALID',
    'FILE_LINK_EXPIRED',
    'STORAGE_UNAVAILABLE',
    'ABORTED',
  ])('%s', (code) => {
    expect(Object.keys(en.errors)).toContain(code)
    expect(Object.keys(zh.errors)).toContain(code)
  })
})

/** Every error code the server can put in `{"error":{"code":...}}`, read from its source. */
function serverErrorCodes(): string[] {
  const root = join(import.meta.dirname, '..', '..', 'server', 'src')
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) =>
    f.endsWith('.ts'),
  )
  const codes = new Set<string>()
  for (const f of files) {
    const text = readFileSync(join(root, f), 'utf8')
    for (const m of text.matchAll(/(?:AppError\(\s*\d+,|super\(\s*\d+,)\s*'([A-Z][A-Z0-9_]+)'/g)) {
      codes.add(m[1] as string)
    }
    for (const m of text.matchAll(/code: '([A-Z][A-Z0-9_]+)'/g)) codes.add(m[1] as string)
  }
  return [...codes].sort()
}

describe('every server error code has a message', () => {
  it('finds the codes', () => {
    expect(serverErrorCodes()).toEqual(
      expect.arrayContaining([
        'MEMBER_IDENTITY_MISMATCH',
        'PAYLOAD_TOO_LARGE',
        'SUB2API_UNAVAILABLE',
      ]),
    )
  })
  it.each(serverErrorCodes())('%s', (code) => {
    expect(Object.keys(en.errors)).toContain(code)
    expect(Object.keys(zh.errors)).toContain(code)
  })
})

describe('P4 error codes (contract)', () => {
  it.each([
    'TURNSTILE_FAILED',
    'TURNSTILE_UNAVAILABLE',
    'TURNSTILE_INCOMPLETE',
    'INVALID_ASSIGNEE',
    'CANNOT_MODIFY_SELF',
    'ALREADY_RATED',
    'USER_CONTEXT_DISABLED',
    'LOGO_INVALID',
    'TAG_INVALID',
    'TAG_EXISTS',
    'TOO_MANY_TAGS',
  ])('%s', (code) => {
    expect(Object.keys(en.errors)).toContain(code)
    expect(Object.keys(zh.errors)).toContain(code)
  })
})

describe('P5 error codes (contract)', () => {
  it.each(['BACKUP_RUNNING', 'BACKUP_NOT_FOUND', 'BACKUP_NOT_READY', 'DOWNLOAD_LINK_INVALID'])(
    '%s',
    (code) => {
      expect(Object.keys(en.errors)).toContain(code)
      expect(Object.keys(zh.errors)).toContain(code)
    },
  )
})
