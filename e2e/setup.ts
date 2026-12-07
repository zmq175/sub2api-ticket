import { type APIRequestContext, expect } from '@playwright/test'

// Retry-safe setup shared by the specs. The ticket server (and its database) lives for the whole
// run, so a Playwright retry re-runs `beforeAll` against data the first attempt already created.
// These helpers treat "already there" as done instead of failing the retry on setup.

export const TICKET = 'http://localhost:4101'

export type Auth = { Authorization: string }

export async function sessionFor(request: APIRequestContext, token: string): Promise<string> {
  const res = await request.post(`${TICKET}/api/auth/exchange`, { data: { token } })
  expect(res.ok()).toBeTruthy()
  return ((await res.json()) as { session: string }).session
}

export async function authFor(request: APIRequestContext, token: string): Promise<Auth> {
  return { Authorization: `Bearer ${await sessionFor(request, token)}` }
}

/** Creates the category unless one with the same Chinese name exists; returns its id. */
export async function ensureCategory(
  request: APIRequestContext,
  admin: Auth,
  body: { nameZh: string; nameEn: string; sort: number },
): Promise<string> {
  const list = await request.get(`${TICKET}/api/admin/categories`, { headers: admin })
  expect(list.ok()).toBeTruthy()
  const existing = ((await list.json()) as { id: string; nameZh: string }[]).find(
    (c) => c.nameZh === body.nameZh,
  )
  if (existing) return existing.id
  const res = await request.post(`${TICKET}/api/admin/categories`, { headers: admin, data: body })
  expect(res.status()).toBe(201)
  return ((await res.json()) as { id: string }).id
}

/** Adds a team member; 409 MEMBER_EXISTS (added by an earlier attempt or spec) counts as done. */
export async function ensureTeamMember(
  request: APIRequestContext,
  admin: Auth,
  data: { email: string; role: 'agent' | 'admin' },
): Promise<void> {
  const res = await request.post(`${TICKET}/api/admin/team`, { headers: admin, data })
  if (res.status() === 409) {
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('MEMBER_EXISTS')
    return
  }
  expect(res.status()).toBe(201)
}
