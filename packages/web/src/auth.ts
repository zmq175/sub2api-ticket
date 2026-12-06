import type { Role } from '@sub2api-ticket/shared'
import { reactive } from 'vue'
import type { SessionScope, SessionUser } from './types'

export const auth = reactive<{
  user: SessionUser | null
  scope: SessionScope | null
  role: Role
  error: 'NO_TOKEN' | 'EXCHANGE_FAILED' | 'EXPIRED' | null
  code: string | null
}>({ user: null, scope: null, role: 'user', error: null, code: null })

export const isStaff = () => auth.role === 'agent' || auth.role === 'admin'
