import { afterEach, expect, test, vi } from 'vitest'
import { signSession, verifySession } from '../src/auth/session'

afterEach(() => vi.restoreAllMocks())

test('a failed key derivation is not cached; later calls retry', async () => {
  const secret = 'retry-secret-retry-secret-retry-secret-01'
  const spy = vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new Error('boom'))
  await expect(signSession(secret, 'u1', 1_700_000_000_000)).rejects.toThrow('boom')
  spy.mockRestore()
  const { token } = await signSession(secret, 'u1', 1_700_000_000_000)
  expect(await verifySession(secret, token, 1_700_000_000_000)).toEqual({ userId: 'u1' })
})
