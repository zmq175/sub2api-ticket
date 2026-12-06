<script setup lang="ts">
import type { AttachmentConfig } from '@sub2api-ticket/shared'
import { onMounted, ref } from 'vue'
import { getAttachmentConfig } from '../attachments'
// biome-ignore lint/style/useImportType: also used as a component in the template
import AttachmentComposer from './AttachmentComposer.vue'
import MarkdownEditor from './MarkdownEditor.vue'

export type ReplyPayload = {
  body: string
  attachmentIds: string[]
  kind: 'public' | 'internal'
  setStatus?: 'in_progress' | 'waiting_user' | 'resolved'
}

defineProps<{ staff: boolean; busy: boolean }>()
const emit = defineEmits<{ submit: [ReplyPayload] }>()

const body = ref('')
const kind = ref<'public' | 'internal'>('public')
const attachmentIds = ref<string[]>([])
const attachmentConfig = ref<AttachmentConfig | null>(null)
const uploading = ref(false)
const composer = ref<InstanceType<typeof AttachmentComposer> | null>(null)
const setStatus = ref<'' | 'in_progress' | 'waiting_user' | 'resolved'>('')

onMounted(() => {
  // Attachments are optional: without a config the box simply has no composer.
  getAttachmentConfig().then(
    (c) => {
      attachmentConfig.value = c
    },
    () => {},
  )
})

function send() {
  const text = body.value.trim()
  if ((!text && attachmentIds.value.length === 0) || uploading.value) return
  const payload: ReplyPayload = {
    body: text,
    attachmentIds: attachmentIds.value,
    kind: kind.value,
  }
  if (kind.value === 'public' && setStatus.value) payload.setStatus = setStatus.value
  emit('submit', payload)
}

defineExpose({
  reset() {
    body.value = ''
    attachmentIds.value = []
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
    <div @paste="composer?.onPaste($event)">
      <MarkdownEditor v-model="body" :placeholder="$t('detail.replyPlaceholder')" :rows="5" />
    </div>
    <AttachmentComposer
      v-if="attachmentConfig"
      ref="composer"
      v-model="attachmentIds"
      :config="attachmentConfig"
      @busy="uploading = $event"
    />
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
      <button class="btn-primary" :disabled="busy || uploading || (!body.trim() && attachmentIds.length === 0)">
        {{ busy ? $t('detail.sending') : $t('detail.send') }}
      </button>
    </div>
  </form>
</template>
