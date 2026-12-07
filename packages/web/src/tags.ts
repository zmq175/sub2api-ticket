import type { TagDto } from '@sub2api-ticket/shared'
import { ref } from 'vue'
import { api } from './api'

/** Every tag (`GET /api/agent/tags`): queue filter and editor suggestions. */
export const tags = ref<TagDto[]>([])
let loaded: Promise<void> | null = null

export function loadTags(force = false): Promise<void> {
  if (!loaded || force) {
    loaded = api<{ items: TagDto[] }>('/api/agent/tags')
      .then((r) => {
        tags.value = r.items
      })
      .catch((e) => {
        loaded = null
        throw e
      })
  }
  return loaded
}
