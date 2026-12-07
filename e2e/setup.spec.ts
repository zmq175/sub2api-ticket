import { expect, test } from '@playwright/test'
import { authFor, ensureCategory, ensureTeamMember, TICKET } from './setup'

// A Playwright retry re-runs `beforeAll` against the same server and database. Running the setup
// a second time must succeed and change nothing, so a retry reports the real failure.
test('setup helpers are retry-safe', async ({ request }) => {
  const admin = await authFor(request, 'admin-token')
  const body = { nameZh: '重试分类', nameEn: 'Retry category', sort: 9 }
  const first = await ensureCategory(request, admin, body)
  const second = await ensureCategory(request, admin, body)
  expect(second).toBe(first)
  const cats = await request.get(`${TICKET}/api/admin/categories`, { headers: admin })
  const named = ((await cats.json()) as { nameZh: string }[]).filter(
    (c) => c.nameZh === body.nameZh,
  )
  expect(named).toHaveLength(1)

  const member = { email: 'retry-agent@e2e.test', role: 'agent' as const }
  await ensureTeamMember(request, admin, member)
  await ensureTeamMember(request, admin, member)
  const team = await request.get(`${TICKET}/api/admin/team`, { headers: admin })
  const rows = ((await team.json()) as { email: string | null }[]).filter(
    (m) => (m.email ?? '').toLowerCase() === member.email,
  )
  expect(rows).toHaveLength(1)
})
