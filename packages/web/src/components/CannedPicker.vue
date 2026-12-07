<script setup lang="ts">
import type { CannedReplyDto } from '@sub2api-ticket/shared'
import { computed, nextTick, ref } from 'vue'
import { api } from '../api'
import { type CannedValues, fillCanned } from '../canned'
import { useErrorText } from '../format'

const props = defineProps<{ values: CannedValues }>()
const emit = defineEmits<{ insert: [string] }>()

const errorText = useErrorText()
const open = ref(false)
const items = ref<CannedReplyDto[] | null>(null)
const query = ref('')
const error = ref('')
const search = ref<HTMLInputElement | null>(null)

async function load() {
  error.value = ''
  try {
    items.value = (await api<{ items: CannedReplyDto[] }>('/api/agent/canned')).items
  } catch (e) {
    error.value = errorText(e)
  }
}

async function toggle() {
  open.value = !open.value
  if (!open.value) return
  query.value = ''
  // Loaded on every opening: replies edited in another tab show up without a reload.
  await load()
  await nextTick()
  search.value?.focus()
}

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = items.value ?? []
  return q
    ? list.filter((c) => c.title.toLowerCase().includes(q) || c.body.toLowerCase().includes(q))
    : list
})

function choose(c: CannedReplyDto) {
  emit('insert', fillCanned(c.body, props.values))
  open.value = false
}
</script>

<template>
  <div class="relative" @keydown.esc.stop="open = false">
    <button
      type="button"
      class="btn-ghost"
      :aria-expanded="open"
      aria-haspopup="listbox"
      data-test="canned-open"
      @click="toggle"
    >
      {{ $t('canned.pick') }}
    </button>
    <div
      v-if="open"
      class="card absolute bottom-full left-0 z-20 mb-1 w-80 max-w-[90vw] space-y-2 p-2 shadow-lg"
    >
      <input
        ref="search"
        v-model="query"
        class="input"
        :placeholder="$t('canned.search')"
        :aria-label="$t('canned.search')"
        data-test="canned-search"
      />
      <p v-if="error" class="error-text text-xs">{{ error }}</p>
      <p v-else-if="!items" class="text-xs text-gray-500">{{ $t('common.loading') }}</p>
      <p v-else-if="!filtered.length" class="text-xs text-gray-500">
        {{ items.length ? $t('canned.noMatch') : $t('canned.empty') }}
      </p>
      <ul v-else class="max-h-64 overflow-auto" role="listbox" :aria-label="$t('canned.pick')">
        <li v-for="c in filtered" :key="c.id" role="option" aria-selected="false">
          <button
            type="button"
            class="w-full rounded px-2 py-1.5 text-left text-sm hover:bg-gray-100 dark:hover:bg-gray-700"
            data-test="canned-item"
            @click="choose(c)"
          >
            <span class="font-medium">{{ c.title }}</span>
            <span v-if="c.shared" class="ml-1 text-xs text-gray-500">{{ $t('canned.sharedBadge') }}</span>
            <span class="block truncate text-xs text-gray-500">{{ c.body }}</span>
          </button>
        </li>
      </ul>
      <RouterLink to="/agent/canned" class="block text-right text-xs text-primary">
        {{ $t('canned.manage') }}
      </RouterLink>
    </div>
  </div>
</template>
