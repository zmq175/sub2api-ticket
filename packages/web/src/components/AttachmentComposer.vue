<script setup lang="ts">
import type { AttachmentConfig, AttachmentDto } from '@sub2api-ticket/shared'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ApiError, api } from '../api'
import { COMPRESS_DEFAULTS, compressImage, uploadAttachment } from '../attachments'
import { useErrorText } from '../format'

type Item = {
  key: number
  name: string
  previewUrl: string
  progress: number
  status: 'queued' | 'processing' | 'uploading' | 'done' | 'error'
  dto?: AttachmentDto
  error?: unknown
  ctrl: AbortController
}

const props = defineProps<{ config: AttachmentConfig }>()
const ids = defineModel<string[]>({ required: true })
const emit = defineEmits<{ busy: [boolean] }>()
const errorText = useErrorText()

const items = ref<Item[]>([])
const original = ref(!props.config.clientCompression)
/** Nested dragenter/dragleave pairs: leaving a child element must not drop the highlight. */
const dragDepth = ref(0)
const dragging = computed(() => dragDepth.value > 0)
/** Files left out of the last add because the message was full (0 = none). */
const overflow = ref(0)
const picker = ref<HTMLInputElement | null>(null)
let seq = 0

const usedSlots = computed(() => items.value.filter((i) => i.status !== 'error').length)
const atMax = computed(() => usedSlots.value >= props.config.maxPerMessage)
const busy = computed(() =>
  items.value.some(
    (i) => i.status === 'queued' || i.status === 'processing' || i.status === 'uploading',
  ),
)

// At most two files are decoded/uploaded at once: bounds browser memory and, on Workers,
// the number of whole images the server holds in memory for one user.
const MAX_PARALLEL = 2
let active = 0
const waiting: (() => void)[] = []
function acquire(): Promise<void> {
  if (active < MAX_PARALLEL) {
    active++
    return Promise.resolve()
  }
  return new Promise((resolve) => waiting.push(resolve))
}
function release() {
  const next = waiting.shift()
  if (next) next()
  else active--
}
watch(busy, (b) => emit('busy', b))

function syncIds() {
  const next = items.value.flatMap((i) => (i.status === 'done' && i.dto ? [i.dto.id] : []))
  if (next.join() !== ids.value.join()) ids.value = next
}

// The parent clears the ids after a successful submit: forget the items without deleting them.
watch(ids, (v) => {
  if (v.length === 0 && items.value.some((i) => i.status === 'done')) {
    for (const i of items.value.filter((x) => x.status === 'done'))
      URL.revokeObjectURL(i.previewUrl)
    items.value = items.value.filter((i) => i.status !== 'done')
  }
})

function fail(item: Item, e: unknown) {
  item.status = 'error'
  item.error = e
}

async function process(item: Item, file: File, skipCompression: boolean) {
  await acquire()
  try {
    if (item.ctrl.signal.aborted) return
    item.status = 'processing'
    // Files over maxBytes (even when it is under the 1 MiB default threshold) get compressed.
    const blob = skipCompression
      ? file
      : await compressImage(file, {
          ...COMPRESS_DEFAULTS,
          thresholdBytes: Math.min(COMPRESS_DEFAULTS.thresholdBytes, props.config.maxBytes),
        })
    if (item.ctrl.signal.aborted) return
    if (blob.size > props.config.maxBytes) {
      return fail(item, new ApiError(413, 'ATTACHMENT_TOO_LARGE', 'Too large'))
    }
    item.status = 'uploading'
    const dto = await uploadAttachment(
      blob,
      file.name,
      (f) => {
        item.progress = f
      },
      item.ctrl.signal,
    )
    if (item.ctrl.signal.aborted) return
    item.dto = dto
    item.progress = 1
    item.status = 'done'
    syncIds()
  } catch (e) {
    if (!item.ctrl.signal.aborted) fail(item, e)
  } finally {
    release()
  }
}

function addFiles(files: Iterable<File>) {
  overflow.value = 0
  for (const file of files) {
    const unsupported = !(props.config.mimeTypes as string[]).includes(file.type)
    if (!unsupported && atMax.value) {
      overflow.value++
      continue
    }
    items.value.push(newItem(file))
    // Mutate through the reactive proxy, not the raw object that was pushed.
    const item = items.value[items.value.length - 1] as Item
    if (unsupported) {
      fail(item, new ApiError(415, 'ATTACHMENT_TYPE_UNSUPPORTED', 'Unsupported'))
      continue
    }
    void process(item, file, original.value)
  }
}

function newItem(file: File): Item {
  return {
    key: ++seq,
    name: file.name,
    previewUrl: URL.createObjectURL(file),
    progress: 0,
    status: 'queued',
    ctrl: new AbortController(),
  }
}

async function remove(item: Item) {
  item.ctrl.abort()
  items.value = items.value.filter((i) => i.key !== item.key)
  overflow.value = 0
  URL.revokeObjectURL(item.previewUrl)
  syncIds()
  if (item.status === 'done' && item.dto) {
    try {
      await api(`/api/attachments/${item.dto.id}`, { method: 'DELETE' })
    } catch {
      // The row is dropped from the message anyway; the server sweeps unreferenced uploads.
    }
  }
}

function onPick(e: Event) {
  const input = e.target as HTMLInputElement
  addFiles(Array.from(input.files ?? []))
  input.value = ''
}

function onDrop(e: DragEvent) {
  dragDepth.value = 0
  addFiles(Array.from(e.dataTransfer?.files ?? []))
}

/**
 * Image pastes become attachments; pastes without files fall through to the textarea. When the
 * clipboard also has text (e.g. copied from a document), the text still pastes normally.
 */
function onPaste(e: ClipboardEvent) {
  const files = Array.from(e.clipboardData?.files ?? [])
  if (files.length === 0) return
  if (!Array.from(e.clipboardData?.types ?? []).includes('text/plain')) e.preventDefault()
  addFiles(files)
}

onBeforeUnmount(() => {
  for (const i of items.value) {
    i.ctrl.abort()
    URL.revokeObjectURL(i.previewUrl)
  }
})

defineExpose({ onPaste })
</script>

<template>
  <div
    class="rounded-lg border border-dashed p-3 text-sm transition-colors"
    :class="
      dragging
        ? 'border-primary bg-primary/5'
        : 'border-gray-300 dark:border-dark-600'
    "
    data-test="att-zone"
    @dragenter.prevent="dragDepth++"
    @dragover.prevent
    @dragleave.prevent="dragDepth = Math.max(0, dragDepth - 1)"
    @drop.prevent="onDrop"
    @paste="onPaste"
  >
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <button
        type="button"
        class="btn-ghost"
        :disabled="atMax"
        @click="picker?.click()"
      >
        {{ $t('attachments.add') }}
      </button>
      <input
        ref="picker"
        type="file"
        multiple
        class="hidden"
        :accept="config.mimeTypes.join(',')"
        :disabled="atMax"
        @change="onPick"
      />
      <span class="text-xs text-gray-500">
        {{ atMax ? $t('attachments.max', { n: config.maxPerMessage }) : $t('attachments.hint') }}
      </span>
      <label class="ml-auto flex items-center gap-1.5 text-xs text-gray-500">
        <input v-model="original" type="checkbox" data-test="att-original" />
        {{ $t('attachments.original') }}
      </label>
    </div>
    <p v-if="overflow" class="mt-2 text-xs text-amber-700 dark:text-amber-300" role="alert" data-test="att-overflow">
      {{ $t('attachments.overflow', { n: overflow, max: config.maxPerMessage }) }}
    </p>
    <ul v-if="items.length" class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
      <li
        v-for="item in items"
        :key="item.key"
        class="relative overflow-hidden rounded-md border border-gray-200 dark:border-dark-700"
        data-test="att-item"
      >
        <img :src="item.previewUrl" :alt="item.name" class="h-24 w-full object-cover" />
        <button
          type="button"
          class="absolute right-1 top-1 rounded-full bg-black/60 px-1.5 text-white"
          :aria-label="$t('attachments.removeNamed', { name: item.name })"
          data-test="att-remove"
          @click="remove(item)"
        >
          ×
        </button>
        <div class="px-2 py-1">
          <p class="truncate text-xs text-gray-500">{{ item.name }}</p>
          <p v-if="item.status === 'error'" class="text-xs text-red-600" role="alert">
            {{ errorText(item.error) }}
          </p>
          <p
            v-else-if="item.status === 'queued'"
            class="text-xs text-gray-500"
            data-test="att-queued"
          >
            {{ $t('attachments.queued') }}
          </p>
          <p v-else-if="item.status === 'processing'" class="text-xs text-gray-500">
            {{ $t('attachments.processing') }}
          </p>
          <div
            v-else-if="item.status === 'uploading'"
            class="mt-1 h-1.5 overflow-hidden rounded bg-gray-200 dark:bg-dark-700"
            role="progressbar"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="Math.round(item.progress * 100)"
            :aria-label="$t('attachments.uploading', { name: item.name })"
          >
            <div
              class="h-full bg-primary transition-all"
              :style="{ width: `${Math.round(item.progress * 100)}%` }"
              data-test="att-progress"
            />
          </div>
        </div>
      </li>
    </ul>
  </div>
</template>
