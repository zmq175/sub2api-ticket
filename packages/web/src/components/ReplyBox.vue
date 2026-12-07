<script setup lang="ts">
import type { AttachmentConfig } from '@sub2api-ticket/shared'
import { onMounted, ref, watch } from 'vue'
import { getAttachmentConfig } from '../attachments'
import type { CannedValues } from '../canned'
// biome-ignore lint/style/useImportType: also used as a component in the template
import AttachmentComposer from './AttachmentComposer.vue'
import CannedPicker from './CannedPicker.vue'
// biome-ignore lint/style/useImportType: also used as a component in the template
import MarkdownEditor from './MarkdownEditor.vue'

export type ReplyPayload = {
  body: string
  attachmentIds: string[]
  kind: 'public' | 'internal'
  setStatus?: 'in_progress' | 'waiting_user' | 'resolved'
}

defineProps<{
  staff: boolean
  busy: boolean
  /** Staff only: values for the canned-reply variables (no picker without them). */
  cannedValues?: CannedValues
}>()
const emit = defineEmits<{
  submit: [ReplyPayload]
  /** True while the box holds a draft (drives the "replying" presence). */
  drafting: [boolean]
}>()

const body = ref('')
const kind = ref<'public' | 'internal'>('public')
const attachmentIds = ref<string[]>([])
const attachmentConfig = ref<AttachmentConfig | null>(null)
const uploading = ref(false)
const composer = ref<InstanceType<typeof AttachmentComposer> | null>(null)
const setStatus = ref<'' | 'in_progress' | 'waiting_user' | 'resolved'>('')
const editor = ref<InstanceType<typeof MarkdownEditor> | null>(null)

const hasDraft = ref(false)
watch(body, (v) => {
  const next = v.trim() !== ''
  if (next !== hasDraft.value) {
    hasDraft.value = next
    emit('drafting', next)
  }
})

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
  <form class="card space-y-3 p-4 sm:p-5" @submit.prevent="send">
    <div v-if="staff" class="inline-flex gap-1 rounded-xl bg-gray-100 p-1 text-sm dark:bg-dark-800">
      <button
        v-for="k in ['public', 'internal'] as const"
        :key="k"
        type="button"
        class="rounded-lg px-3 py-1 font-medium transition-colors"
        :class="
          kind === k
            ? k === 'internal'
              ? 'bg-amber-100 text-amber-900 shadow-sm dark:bg-amber-900/60 dark:text-amber-100'
              : 'bg-white text-gray-900 shadow-sm dark:bg-dark-700 dark:text-white'
            : 'text-gray-500 hover:text-gray-800 dark:text-dark-400 dark:hover:text-gray-200'
        "
        @click="kind = k"
      >
        {{ k === 'public' ? $t('detail.publicReply') : $t('detail.internalNote') }}
      </button>
    </div>
    <div @paste="composer?.onPaste($event)">
      <MarkdownEditor
        ref="editor"
        v-model="body"
        :placeholder="$t('detail.replyPlaceholder')"
        :rows="5"
      />
    </div>
    <AttachmentComposer
      v-if="attachmentConfig"
      ref="composer"
      v-model="attachmentIds"
      :config="attachmentConfig"
      @busy="uploading = $event"
    />
    <div class="flex flex-wrap items-center justify-end gap-2">
      <CannedPicker
        v-if="staff && cannedValues"
        class="mr-auto"
        :values="cannedValues"
        @insert="editor?.insert($event)"
      />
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
