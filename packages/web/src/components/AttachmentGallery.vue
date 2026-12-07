<script setup lang="ts">
import type { AttachmentDto } from '@sub2api-ticket/shared'
import { ref } from 'vue'
import ImageLightbox from './ImageLightbox.vue'

defineProps<{ attachments: AttachmentDto[] }>()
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

function show(i: number, e: MouseEvent) {
  // Safari does not focus buttons on click; focus explicitly so the lightbox can return here.
  ;(e.currentTarget as HTMLElement | null)?.focus()
  index.value = i
  open.value = true
}
</script>

<template>
  <div v-if="attachments.length" class="mt-3 flex flex-wrap gap-2">
    <button
      v-for="(a, i) in attachments"
      :key="a.id"
      type="button"
      class="overflow-hidden rounded-lg border border-gray-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary dark:border-gray-700"
      @click="show(i, $event)"
    >
      <img
        :src="a.url ?? undefined"
        :width="a.width ?? undefined"
        :height="a.height ?? undefined"
        loading="lazy"
        decoding="async"
        :alt="a.filename ?? $t('attachments.imageN', { n: i + 1 })"
        class="block h-32 w-32 object-cover sm:h-40 sm:w-40"
        @error="onError"
      />
    </button>
    <ImageLightbox v-model:open="open" v-model:index="index" :items="attachments" />
  </div>
</template>
