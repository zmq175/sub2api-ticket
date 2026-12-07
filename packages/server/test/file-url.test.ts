import { describe, expect, test, vi } from 'vitest'
import { signFileUrl, verifyFileUrl } from '../src/security/file-url'

const SECRET = 'file-url-secret-file-url-secret-0123456'
const parse = (url: string) => {
  const u = new URL(url, 'http://x')
  return {
    exp: u.searchParams.get('exp') as string,
    sig: u.searchParams.get('sig') as string,
    g: u.searchParams.get('g') as string,
  }
}

/** The current-generation getter `verifyFileUrl` calls once the MAC has verified. */
const gen = (g: number | null) => async () => g

describe('file url', () => {
  test('the HMAC key is imported once per secret, not on every call', async () => {
    const secret = 'file-url-cache-secret-file-url-cache-0001'
    const spy = vi.spyOn(crypto.subtle, 'importKey')
    try {
      const first = await signFileUrl(secret, 'a', 0, 0)
      const imports = spy.mock.calls.length
      expect(imports).toBeGreaterThan(0)
      for (let i = 0; i < 5; i++) {
        const { url } = await signFileUrl(secret, `id-${i}`, i, 0)
        expect(await verifyFileUrl(secret, `id-${i}`, parse(url), i, gen(0))).toBe('ok')
      }
      expect(await verifyFileUrl(secret, 'a', parse(first.url), 0, gen(0))).toBe('ok')
      expect(spy.mock.calls.length).toBe(imports)
      // another secret gets its own key
      await signFileUrl(`${secret}-2`, 'a', 0, 0)
      expect(spy.mock.calls.length).toBeGreaterThan(imports)
    } finally {
      spy.mockRestore()
    }
  })

  test('exp rounds up to 5-minute boundary; the generation is the last parameter', async () => {
    expect((await signFileUrl(SECRET, 'a', 0, 0)).expiresAt).toBe(600_000)
    expect((await signFileUrl(SECRET, 'a', 1, 0)).expiresAt).toBe(900_000)
    const s = await signFileUrl(SECRET, 'abc', 0, 7)
    expect(s.url).toBe(`/api/files/abc?exp=600000&sig=${parse(s.url).sig}&g=7`)
  })

  test('verify ok / expired / invalid', async () => {
    const { url, expiresAt } = await signFileUrl(SECRET, 'a', 1000, 0)
    const q = parse(url)
    expect(await verifyFileUrl(SECRET, 'a', q, 1000, gen(0))).toBe('ok')
    expect(await verifyFileUrl(SECRET, 'a', q, expiresAt, gen(0))).toBe('ok')
    expect(await verifyFileUrl(SECRET, 'a', q, expiresAt + 1, gen(0))).toBe('expired')
    expect(await verifyFileUrl(SECRET, 'b', q, 1000, gen(0))).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', { ...q, exp: '12x' }, 1000, gen(0))).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', { ...q, exp: '' }, 1000, gen(0))).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', { ...q, sig: '' }, 1000, gen(0))).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', { ...q, sig: '***' }, 1000, gen(0))).toBe('invalid')
    // An expired but forged link is invalid, not expired.
    expect(await verifyFileUrl(SECRET, 'b', q, expiresAt + 1, gen(0))).toBe('invalid')
  })

  test('a URL is valid only for the current link generation', async () => {
    const { url, expiresAt } = await signFileUrl(SECRET, 'a', 1000, 5)
    const q = parse(url)
    expect(await verifyFileUrl(SECRET, 'a', q, 1000, gen(5))).toBe('ok')
    // revoked since (generation raised): invalid, even once also expired
    expect(await verifyFileUrl(SECRET, 'a', q, 1000, gen(6))).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', q, expiresAt + 1, gen(6))).toBe('invalid')
    // unreadable generation: nothing verifies
    expect(await verifyFileUrl(SECRET, 'a', q, 1000, gen(null))).toBe('invalid')
    // g is under the MAC: rewriting it to the current generation does not help
    expect(await verifyFileUrl(SECRET, 'a', { ...q, g: '6' }, 1000, gen(6))).toBe('invalid')
    for (const g of ['', '05', '-1', '1.0', 'x', '1'.repeat(17)]) {
      expect(await verifyFileUrl(SECRET, 'a', { ...q, g }, 1000, gen(5))).toBe('invalid')
    }
  })

  test('the current generation is read only after the MAC verifies', async () => {
    const { url } = await signFileUrl(SECRET, 'a', 1000, 5)
    const q = parse(url)
    let reads = 0
    const counted = async () => {
      reads++
      return 5
    }
    const junk = 'A'.repeat(43)
    expect(await verifyFileUrl(SECRET, 'a', { ...q, sig: junk }, 1000, counted)).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'b', q, 1000, counted)).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', { ...q, exp: 'x' }, 1000, counted)).toBe('invalid')
    expect(reads).toBe(0)
    expect(await verifyFileUrl(SECRET, 'a', q, 1000, counted)).toBe('ok')
    expect(reads).toBe(1)
  })

  test('verify is stable across keys', async () => {
    const { url } = await signFileUrl(SECRET, 'a', 0, 0)
    expect(await verifyFileUrl(`${SECRET}-other`, 'a', parse(url), 0, gen(0))).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', parse(url), 0, gen(0))).toBe('ok')
  })
})
