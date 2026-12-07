<script setup lang="ts">
import { nextTick, ref } from 'vue'
import MarkdownView from './MarkdownView.vue'

defineProps<{ placeholder?: string; rows?: number; required?: boolean; maxlength?: number }>()
const model = defineModel<string>({ required: true })
const tab = ref<'write' | 'preview'>('write')
const textarea = ref<HTMLTextAreaElement | null>(null)

defineExpose({
  /** Puts `text` at the cursor (replacing a selection), or at the end from the preview tab. */
  async insert(text: string) {
    const el = tab.value === 'write' ? textarea.value : null
    const value = model.value
    const start = el ? el.selectionStart : value.length
    const end = el ? el.selectionEnd : value.length
    model.value = value.slice(0, start) + text + value.slice(end)
    tab.value = 'write'
    await nextTick()
    const cursor = start + text.length
    textarea.value?.focus()
    textarea.value?.setSelectionRange(cursor, cursor)
  },
})
</script>

<template>
  <div>
    <div class="mb-1 flex gap-1 text-sm">
      <button
        v-for="k in ['write', 'preview'] as const"
        :key="k"
        type="button"
        class="rounded-md px-2.5 py-1"
        :class="
          tab === k
            ? 'bg-primary/10 font-medium text-primary'
            : 'text-gray-500 hover:text-gray-800 dark:hover:text-gray-200'
        "
        @click="tab = k"
      >
        {{ $t(`newTicket.${k}`) }}
      </button>
      <span class="ml-auto self-center text-xs text-gray-400">{{ $t('newTicket.bodyHint') }}</span>
    </div>
    <textarea
      v-if="tab === 'write'"
      ref="textarea"
      v-model="model"
      class="input font-mono"
      :rows="rows ?? 8"
      :placeholder="placeholder"
      :required="required"
      :maxlength="maxlength"
    />
    <div v-else class="input min-h-24 overflow-auto">
      <MarkdownView v-if="model.trim()" :source="model" />
      <p v-else class="text-sm text-gray-400">{{ $t('newTicket.previewEmpty') }}</p>
    </div>
  </div>
</template>
