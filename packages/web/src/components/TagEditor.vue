<script setup lang="ts">
import { MAX_TAGS_PER_TICKET } from '@sub2api-ticket/shared'
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '../api'
import { useErrorText } from '../format'
import { validTagName } from '../tag-name'
import { tags as allTags, loadTags } from '../tags'

/** `readonly`: the ticket is closed (the server answers 409 TICKET_CLOSED): plain chips only. */
const props = defineProps<{ ticketNumber: number; readonly?: boolean }>()
const model = defineModel<string[]>({ required: true })

const { t } = useI18n()
const errorText = useErrorText()
const input = ref('')
const error = ref('')
const busy = ref(false)

onMounted(() => {
  if (!props.readonly) loadTags().catch(() => {}) // suggestions only
})

async function save(next: string[]) {
  busy.value = true
  error.value = ''
  try {
    const r = await api<{ tags: string[] }>(`/api/agent/tickets/${props.ticketNumber}/tags`, {
      method: 'PUT',
      body: JSON.stringify({ tags: next }),
    })
    model.value = r.tags
    input.value = ''
    // A new name creates a tag: refresh the suggestions and the queue filter.
    if (next.length > 0) loadTags(true).catch(() => {})
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

/** Same rules as the server (trimmed, 1–32 code points, unique by lowercase, at most 10). */
function add() {
  error.value = ''
  if (!input.value.trim()) return
  const name = validTagName(input.value)
  if (!name) {
    error.value = t('errors.TAG_INVALID')
    return
  }
  if (model.value.some((x) => x.toLowerCase() === name.toLowerCase())) {
    input.value = ''
    return
  }
  if (model.value.length >= MAX_TAGS_PER_TICKET) {
    error.value = t('errors.TOO_MANY_TAGS')
    return
  }
  save([...model.value, name])
}

function remove(name: string) {
  save(model.value.filter((x) => x !== name))
}
</script>

<template>
  <div>
    <span class="label">{{ $t('tags.label') }}</span>
    <ul v-if="model.length" class="mb-2 flex flex-wrap gap-1">
      <li
        v-for="name in model"
        :key="name"
        class="flex items-center gap-1 rounded-full bg-gray-100 py-0.5 pl-2 pr-1 text-xs dark:bg-gray-700"
      >
        <span data-test="tag-chip">{{ name }}</span>
        <button
          v-if="!readonly"
          type="button"
          class="rounded-full px-1 text-gray-500 hover:bg-gray-200 hover:text-gray-800 dark:hover:bg-gray-600"
          :aria-label="$t('tags.remove', { name })"
          :disabled="busy"
          data-test="tag-remove"
          @click="remove(name)"
        >
          ×
        </button>
      </li>
    </ul>
    <p v-else-if="readonly" class="text-sm text-gray-500">{{ $t('common.none') }}</p>
    <div v-if="!readonly" class="flex gap-1">
      <input
        v-model="input"
        class="input"
        :list="`tag-options-${ticketNumber}`"
        :placeholder="$t('tags.placeholder')"
        :aria-label="$t('tags.placeholder')"
        :disabled="busy"
        data-test="tag-input"
        @keydown.enter.prevent="add"
      />
      <button type="button" class="btn-ghost" :disabled="busy || !input.trim()" @click="add">
        {{ $t('common.add') }}
      </button>
    </div>
    <datalist v-if="!readonly" :id="`tag-options-${ticketNumber}`">
      <option v-for="tag in allTags" :key="tag.id" :value="tag.name" />
    </datalist>
    <p v-if="error" class="error-text mt-1 text-xs" role="alert">{{ error }}</p>
  </div>
</template>
