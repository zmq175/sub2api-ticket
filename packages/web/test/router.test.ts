import { describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../src/router'
import { bootstrapSession } from '../src/session'

describe('router vs token scrub', () => {
  it('does not restore the token URL on the initial navigation', async () => {
    window.happyDOM.setURL('http://localhost/?user_id=1&token=abc&theme=dark&ui_mode=embedded')
    const api = vi.fn().mockResolvedValue({
      session: 's',
      expiresAt: Date.now() + 1000,
      user: { id: 'u', email: 'a@b.c', username: 'a', role: 'user' },
    })
    await bootstrapSession(window.location, sessionStorage, api)
    createAppRouter() // writes history state from the current (already scrubbed) location
    expect(window.location.href).not.toContain('token=')
    expect(window.location.href).not.toContain('user_id=')
    expect(window.location.search).toContain('ui_mode=embedded')
  })
})
