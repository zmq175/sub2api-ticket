import { expect, test } from 'vitest'
import { AgentPatchBody, subjectSchema, TeamMemberBody } from '../src/index'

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
