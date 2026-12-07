import { SignJWT } from 'jose'
import { afterEach, expect, test, vi } from 'vitest'
import { SESSION_TTL_MS, signSession, verifySession } from '../src/auth/session'
import { deriveKey } from '../src/security/derive-key'

afterEach(() => vi.restoreAllMocks())

test('a failed key derivation is not cached; later calls retry', async () => {
  const secret = 'retry-secret-retry-secret-retry-secret-01'
  const spy = vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new Error('boom'))
  await expect(signSession(secret, 'u1', 1_700_000_000_000)).rejects.toThrow('boom')
  spy.mockRestore()
  const { token } = await signSession(secret, 'u1', 1_700_000_000_000)
  expect(await verifySession(secret, token, 1_700_000_000_000)).toEqual({ userId: 'u1' })
})

test('a scoped session carries its scope and may end before the normal TTL', async () => {
  const secret = 'scope-secret-scope-secret-scope-secret-01'
  const now = 1_700_000_000_000
  const scope = { ticketId: '0190a000-0000-7000-8000-00000000000a', number: 7, generation: 3 }
  const s = await signSession(secret, 'u1', now, { scope, expiresAt: now + 1000 })
  expect(s.expiresAt).toBe(now + 1000)
  expect(await verifySession(secret, s.token, now)).toEqual({ userId: 'u1', scope })
  expect(await verifySession(secret, s.token, now + 1001)).toBeNull()
  // never longer than an ordinary session
  const long = await signSession(secret, 'u1', now, { scope, expiresAt: now + SESSION_TTL_MS * 10 })
  expect(long.expiresAt).toBe(now + SESSION_TTL_MS)
})

test('a session with a malformed scope claim is rejected, not treated as unscoped', async () => {
  const secret = 'scope-secret-scope-secret-scope-secret-01'
  const now = 1_700_000_000_000
  const key = await deriveKey(secret, 'session')
  for (const scp of [
    null,
    'x',
    { t: 'a' },
    { n: 1 },
    { t: '', n: 1 },
    { t: 'a', n: 0 },
    { t: 'a', n: 1.5 },
    { t: 1, n: 1 },
    // the link generation is required (a pre-P4 link session has none)
    { t: 'a', n: 1 },
    { t: 'a', n: 1, g: -1 },
    { t: 'a', n: 1, g: 1.5 },
    { t: 'a', n: 1, g: '0' },
  ]) {
    const token = await new SignJWT({ ems: now + 1000, scp })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('u1')
      .setExpirationTime(Math.ceil((now + 1000) / 1000) + 1)
      .sign(key)
    expect([scp, await verifySession(secret, token, now)]).toEqual([scp, null])
  }
})
