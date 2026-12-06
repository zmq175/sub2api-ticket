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
