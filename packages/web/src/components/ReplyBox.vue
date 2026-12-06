<script setup lang="ts">
import { ref } from 'vue'
import MarkdownEditor from './MarkdownEditor.vue'

export type ReplyPayload = {
  body: string
  kind: 'public' | 'internal'
  setStatus?: 'in_progress' | 'waiting_user' | 'resolved'
}

defineProps<{ staff: boolean; busy: boolean }>()
const emit = defineEmits<{ submit: [ReplyPayload] }>()

const body = ref('')
const kind = ref<'public' | 'internal'>('public')
const setStatus = ref<'' | 'in_progress' | 'waiting_user' | 'resolved'>('')

function send() {
  const text = body.value.trim()
  if (!text) return
  const payload: ReplyPayload = { body: text, kind: kind.value }
  if (kind.value === 'public' && setStatus.value) payload.setStatus = setStatus.value
  emit('submit', payload)
}

defineExpose({
  reset() {
    body.value = ''
    setStatus.value = ''
  },
})
</script>

<template>
  <form class="card space-y-3 p-4" @submit.prevent="send">
    <div v-if="staff" class="flex gap-1 text-sm">
      <button
        v-for="k in ['public', 'internal'] as const"
        :key="k"
        type="button"
        class="rounded-md px-2.5 py-1"
        :class="
          kind === k
            ? k === 'internal'
              ? 'bg-amber-100 font-medium text-amber-900 dark:bg-amber-900 dark:text-amber-100'
              : 'bg-primary/10 font-medium text-primary'
            : 'text-gray-500'
        "
        @click="kind = k"
      >
        {{ k === 'public' ? $t('detail.publicReply') : $t('detail.internalNote') }}
      </button>
    </div>
    <MarkdownEditor v-model="body" :placeholder="$t('detail.replyPlaceholder')" :rows="5" />
    <div class="flex flex-wrap items-center justify-end gap-2">
      <label v-if="staff && kind === 'public'" class="flex items-center gap-2 text-sm">
        <span class="text-gray-500">{{ $t('detail.replyAndSet') }}</span>
        <select v-model="setStatus" class="input w-auto">
          <option value="">{{ $t('detail.keepStatus') }}</option>
          <option v-for="s in ['in_progress', 'waiting_user', 'resolved']" :key="s" :value="s">
            {{ $t(`status.${s}`) }}
          </option>
        </select>
      </label>
      <button class="btn-primary" :disabled="busy || !body.trim()">
        {{ busy ? $t('detail.sending') : $t('detail.send') }}
      </button>
    </div>
  </form>
</template>
