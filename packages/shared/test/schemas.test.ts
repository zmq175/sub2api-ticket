import { expect, test } from 'vitest'
import {
  AgentPatchBody,
  CategoryBody,
  CreateTicketBody,
  QueueQuery,
  subjectSchema,
  TeamMemberBody,
} from '../src/index'

test('subject length counts code points', () => {
  expect(subjectSchema.safeParse('😀'.repeat(200)).success).toBe(true)
  expect(subjectSchema.safeParse('😀'.repeat(201)).success).toBe(false)
  expect(subjectSchema.safeParse('   ').success).toBe(false)
})
test('agent patch requires a field', () => {
  expect(AgentPatchBody.safeParse({}).success).toBe(false)
  expect(AgentPatchBody.safeParse({ assigneeId: null }).success).toBe(true)
})
test('team member needs email or id', () => {
  expect(TeamMemberBody.safeParse({ role: 'agent' }).success).toBe(false)
  expect(TeamMemberBody.safeParse({ role: 'agent', email: 'A@B.co' }).success).toBe(true)
})
test('input bounds', () => {
  const base = { subject: 's', categoryId: 'c', body: 'b' }
  expect(CreateTicketBody.safeParse({ ...base, context: { model: 'x'.repeat(200) } }).success).toBe(
    true,
  )
  for (const k of ['apiKeyName', 'group', 'model', 'requestId']) {
    expect(CreateTicketBody.safeParse({ ...base, context: { [k]: 'x'.repeat(201) } }).success).toBe(
      false,
    )
  }
  const cat = { nameZh: 'a', nameEn: 'b' }
  expect(CategoryBody.safeParse({ ...cat, descriptionZh: 'x'.repeat(500) }).success).toBe(true)
  expect(CategoryBody.safeParse({ ...cat, descriptionEn: 'x'.repeat(501) }).success).toBe(false)
  expect(CategoryBody.safeParse({ ...cat, sort: 2147483648 }).success).toBe(false)
  expect(CategoryBody.safeParse({ ...cat, sort: -2147483649 }).success).toBe(false)
  expect(TeamMemberBody.safeParse({ role: 'agent', sub2apiUserId: 2147483648 }).success).toBe(false)
  expect(TeamMemberBody.safeParse({ role: 'agent', sub2apiUserId: 0 }).success).toBe(false)
  expect(TeamMemberBody.safeParse({ role: 'agent', sub2apiUserId: 2147483647 }).success).toBe(true)
  expect(QueueQuery.safeParse({ pageSize: '50' }).success).toBe(true)
  expect(QueueQuery.safeParse({ pageSize: '51' }).success).toBe(false)
})
