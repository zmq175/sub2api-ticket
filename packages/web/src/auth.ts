import type { Role } from '@sub2api-ticket/shared'
import { reactive } from 'vue'
import type { SessionScope, SessionUser } from './types'

export const auth = reactive<{
  user: SessionUser | null
  scope: SessionScope | null
  role: Role
  error: 'NO_TOKEN' | 'EXCHANGE_FAILED' | 'EXPIRED' | null
  code: string | null
  /** The session that ended came from an email link (it was scoped to one ticket). */
  linkExpired: boolean
}>({ user: null, scope: null, role: 'user', error: null, code: null, linkExpired: false })

/** The server rejected the session: remember whether it was an email-link session, then sign out. */
export function markSessionExpired() {
  auth.linkExpired = !!auth.scope
  auth.user = null
  auth.scope = null
  auth.error = 'EXPIRED'
}

export const isStaff = () => auth.role === 'agent' || auth.role === 'admin'
