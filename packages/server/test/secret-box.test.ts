import { describe, expect, test } from 'vitest'
import { openSecret, SecretBoxError, sealSecret } from '../src/security/secret-box'

const KEY = 'test-secret-test-secret-test-secret-0123'

describe('secret box', () => {
  test('round trips and is non-deterministic', async () => {
    const a = await sealSecret(KEY, 'hunter2 密码')
    const b = await sealSecret(KEY, 'hunter2 密码')
    expect(a).not.toBe(b)
    expect(a).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(a).not.toContain('hunter2')
    expect(await openSecret(KEY, a)).toBe('hunter2 密码')
    expect(await openSecret(KEY, b)).toBe('hunter2 密码')
  })

  test('tamper and wrong key fail', async () => {
    const s = await sealSecret(KEY, 'secret')
    const [v, iv, ct] = s.split('.') as [string, string, string]
    const flipped = `${ct.slice(0, -2)}${ct.endsWith('AA') ? 'BB' : 'AA'}`
    await expect(openSecret(KEY, `${v}.${iv}.${flipped}`)).rejects.toBeInstanceOf(SecretBoxError)
    await expect(openSecret('another-secret-another-secret-another-0', s)).rejects.toBeInstanceOf(
      SecretBoxError,
    )
    await expect(openSecret(KEY, 'v2.a.b')).rejects.toBeInstanceOf(SecretBoxError)
    await expect(openSecret(KEY, 'garbage')).rejects.toBeInstanceOf(SecretBoxError)
    await expect(openSecret(KEY, `${v}.!!.!!`)).rejects.toBeInstanceOf(SecretBoxError)
  })
})
