import { describe, expect, test } from 'vitest'
import { signFileUrl, verifyFileUrl } from '../src/security/file-url'

const SECRET = 'file-url-secret-file-url-secret-0123456'
const parse = (url: string) => {
  const u = new URL(url, 'http://x')
  return { exp: u.searchParams.get('exp') as string, sig: u.searchParams.get('sig') as string }
}

describe('file url', () => {
  test('exp rounds up to 5-minute boundary', async () => {
    expect((await signFileUrl(SECRET, 'a', 0)).expiresAt).toBe(600_000)
    expect((await signFileUrl(SECRET, 'a', 1)).expiresAt).toBe(900_000)
    const s = await signFileUrl(SECRET, 'abc', 0)
    expect(s.url).toBe(`/api/files/abc?exp=600000&sig=${parse(s.url).sig}`)
  })

  test('verify ok / expired / invalid', async () => {
    const { url, expiresAt } = await signFileUrl(SECRET, 'a', 1000)
    const { exp, sig } = parse(url)
    expect(await verifyFileUrl(SECRET, 'a', exp, sig, 1000)).toBe('ok')
    expect(await verifyFileUrl(SECRET, 'a', exp, sig, expiresAt)).toBe('ok')
    expect(await verifyFileUrl(SECRET, 'a', exp, sig, expiresAt + 1)).toBe('expired')
    expect(await verifyFileUrl(SECRET, 'b', exp, sig, 1000)).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', '12x', sig, 1000)).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', '', sig, 1000)).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', exp, '', 1000)).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', exp, '***', 1000)).toBe('invalid')
    // An expired but forged link is invalid, not expired.
    expect(await verifyFileUrl(SECRET, 'b', exp, sig, expiresAt + 1)).toBe('invalid')
  })

  test('verify is stable across keys', async () => {
    const { url } = await signFileUrl(SECRET, 'a', 0)
    const { exp, sig } = parse(url)
    expect(await verifyFileUrl(`${SECRET}-other`, 'a', exp, sig, 0)).toBe('invalid')
    expect(await verifyFileUrl(SECRET, 'a', exp, sig, 0)).toBe('ok')
  })
})
