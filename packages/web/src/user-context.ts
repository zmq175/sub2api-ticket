import { reactive } from 'vue'

/**
 * The requester-context lookup answered 409 USER_CONTEXT_DISABLED: hide its button for the rest of
 * the session instead of offering it on every ticket (an admin turning it on later needs a reload).
 */
export const userContext = reactive({ disabled: false })

/** Tests only. */
export function resetUserContextMemo() {
  userContext.disabled = false
}
