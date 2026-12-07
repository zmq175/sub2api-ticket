import { MAX_TAG_LENGTH } from '@sub2api-ticket/shared'

/** The server's tag-name rule: trimmed, 1–32 code points. Returns the trimmed name or null. */
export function validTagName(raw: string): string | null {
  const name = raw.trim()
  const length = [...name].length
  return length >= 1 && length <= MAX_TAG_LENGTH ? name : null
}
