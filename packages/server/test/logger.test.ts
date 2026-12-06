import { describe, expect, test } from 'vitest'
import { createLogger, redact } from '../src/logging/logger'

describe('redact', () => {
  test('removes secrets, keeps harmless data', () => {
    const out = JSON.stringify(
      redact({
        token: 'x',
        headers: { Authorization: 'Bearer y' },
        url: 'https://t.co/?token=abc&lang=zh',
        nested: { apiKey: 'k', password: 'p' },
      }),
    )
    for (const s of ['"x"', 'Bearer y', 'abc', '"k"', '"p"']) expect(out).not.toContain(s)
    expect(out).toContain('lang=zh')
  })
  test('redacts bearer strings and arrays', () => {
    const out = JSON.stringify(redact(['Authorization: Bearer abc.def', { a: 1 }]))
    expect(out).not.toContain('abc.def')
    expect(out).toContain('"a":1')
  })
})

describe('createLogger', () => {
  test('writes one redacted JSON line per call and honors level', () => {
    const lines: string[] = []
    const log = createLogger('warn', (l) => lines.push(l))
    log.info('skipped')
    log.warn('hello', { token: 'secret' })
    expect(lines).toHaveLength(1)
    const rec = JSON.parse(lines[0] as string)
    expect(rec.level).toBe('warn')
    expect(rec.msg).toBe('hello')
    expect(lines[0]).not.toContain('secret')
  })
})
