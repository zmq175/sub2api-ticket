<script setup lang="ts">
import type { AttachmentDto } from '@sub2api-ticket/shared'
import { computed, ref } from 'vue'
import ImageLightbox from './ImageLightbox.vue'

const props = defineProps<{ attachments: AttachmentDto[] }>()
const emit = defineEmits<{ expired: [] }>()

const open = ref(false)
const index = ref(0)
let notified = false

/** A failed image almost always means its signed URL expired; tell the parent once per gallery. */
function onError() {
  if (notified) return
  notified = true
  emit('expired')
}

/**
 * Attachments without a URL get a placeholder instead of an image, so they never fail to load and
 * never trigger a link refresh. The URL is null when the retention policy deleted the file
 * (`purgedAt` set) or when the server cannot sign links right now (`purgedAt` null); only the
 * first case says "deleted". The lightbox only pages through the ones that can still be shown.
 */
const viewable = computed(() => props.attachments.filter((a) => a.url !== null))

function show(a: AttachmentDto, e: MouseEvent) {
  // Safari does not focus buttons on click; focus explicitly so the lightbox can return here.
  ;(e.currentTarget as HTMLElement | null)?.focus()
  index.value = viewable.value.indexOf(a)
  open.value = true
}
</script>

<template>
  <div v-if="attachments.length" class="mt-3 flex flex-wrap gap-2">
    <template v-for="(a, i) in attachments" :key="a.id">
      <div
        v-if="a.url === null"
        data-test="attachment-unavailable"
        class="flex h-32 w-32 items-center justify-center rounded-lg border border-dashed border-gray-300 p-2 text-center text-xs text-gray-500 sm:h-40 sm:w-40 dark:border-dark-600 dark:text-dark-400"
      >
        {{ a.purgedAt !== null ? $t('attachments.purged') : $t('attachments.unavailable') }}
      </div>
      <button
        v-else
        type="button"
        class="overflow-hidden rounded-lg border border-gray-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary dark:border-dark-700"
        @click="show(a, $event)"
      >
        <img
          :src="a.url"
          :width="a.width ?? undefined"
          :height="a.height ?? undefined"
          loading="lazy"
          decoding="async"
          :alt="a.filename ?? $t('attachments.imageN', { n: i + 1 })"
          class="block h-32 w-32 object-cover sm:h-40 sm:w-40"
          @error="onError"
        />
      </button>
    </template>
    <ImageLightbox v-model:open="open" v-model:index="index" :items="viewable" />
  </div>
</template>
