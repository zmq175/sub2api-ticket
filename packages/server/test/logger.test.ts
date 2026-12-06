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

describe('redact hardening', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'
  test('redacts JWT-shaped strings in free text', () => {
    const out = JSON.stringify(redact(`upstream said ${jwt} was bad`))
    expect(out).not.toContain(jwt)
    expect(out).toContain('upstream said')
  })
  test('redacts URL fragments', () => {
    const a = JSON.stringify(redact('https://x.test/cb#access_token=abc123&state=1'))
    expect(a).not.toContain('abc123')
    const b = JSON.stringify(redact('https://x.test/#token=zzz999'))
    expect(b).not.toContain('zzz999')
  })
  test('jwt and session keys are sensitive', () => {
    const out = JSON.stringify(redact({ jwt: 'aaa', session: 'bbb', Session: 'ccc' }))
    for (const s of ['aaa', 'bbb', 'ccc']) expect(out).not.toContain(s)
  })
  test('bigint does not throw', () => {
    const lines: string[] = []
    const log = createLogger('debug', (l) => lines.push(l))
    expect(() => log.info('n', { id: 12345678901234567890n })).not.toThrow()
    expect(lines[0]).toContain('12345678901234567890')
  })
  test('Basic is case-sensitive and needs a token-like value', () => {
    expect(redact('Basic dXNlcjpwYXNz')).toBe('Basic [REDACTED]')
    expect(redact('basic setup is done')).toBe('basic setup is done')
    expect(redact('Basic setup is done')).toBe('Basic setup is done')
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

describe('error serialization', () => {
  test('includes a redacted stack and cause', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'
    const cause = new Error('upstream https://s.test/p?token=cause-secret failed')
    const err = new Error(`boom Bearer abc.def.ghi`, { cause })
    err.stack = `Error: boom Bearer abc.def.ghi\n    at fetch (https://s.test/?token=stack-secret)\n    at ${jwt}`
    const out = redact(err) as { name: string; message: string; stack: string; cause: unknown }
    expect(out.name).toBe('Error')
    expect(out.stack).toContain('at fetch')
    const text = JSON.stringify(out)
    for (const s of ['abc.def.ghi', 'stack-secret', jwt, 'cause-secret']) {
      expect(text).not.toContain(s)
    }
    expect(out.cause).toMatchObject({ name: 'Error', message: expect.stringContaining('upstream') })
  })

  test('non-error causes are redacted too; circular causes do not loop', () => {
    const a = new Error('a', { cause: { token: 'tok-1', note: 'n' } })
    const ta = JSON.stringify(redact(a))
    expect(ta).not.toContain('tok-1')
    expect(ta).toContain('"note":"n"')
    const b = new Error('b')
    ;(b as { cause?: unknown }).cause = b
    expect(() => JSON.stringify(redact(b))).not.toThrow()
  })
})
