<script setup lang="ts">
import type { AttachmentDto } from '@sub2api-ticket/shared'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps<{ items: AttachmentDto[] }>()
const open = defineModel<boolean>('open', { default: false })
const index = defineModel<number>('index', { default: 0 })

const root = ref<HTMLElement | null>(null)
const closeBtn = ref<HTMLButtonElement | null>(null)
let opener: HTMLElement | null = null

const current = computed(() => props.items[index.value])

function close() {
  open.value = false
}
function go(delta: number) {
  const next = index.value + delta
  if (next >= 0 && next < props.items.length) index.value = next
}

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault()
    close()
  } else if (e.key === 'ArrowLeft') go(-1)
  else if (e.key === 'ArrowRight') go(1)
  else if (e.key === 'Tab' && root.value) {
    const els = [...root.value.querySelectorAll<HTMLElement>('button:not([disabled]), a[href]')]
    const first = els[0]
    const last = els[els.length - 1]
    if (!first || !last) return
    const active = document.activeElement
    if (e.shiftKey && active === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && active === last) {
      e.preventDefault()
      first.focus()
    }
  }
}

watch(
  open,
  async (v) => {
    if (v) {
      opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
      document.addEventListener('keydown', onKey)
      await nextTick()
      closeBtn.value?.focus()
    } else {
      document.removeEventListener('keydown', onKey)
      opener?.focus()
      opener = null
    }
  },
  { immediate: true },
)
onBeforeUnmount(() => document.removeEventListener('keydown', onKey))

const sizeText = computed(() => {
  const a = current.value
  return a?.width && a.height ? `${a.width} × ${a.height}` : ''
})
</script>

<template>
  <!-- On <body>: no ancestor's overflow, transform or z-index can clip or cover the overlay. -->
  <Teleport to="body">
  <div
    v-if="open && current"
    ref="root"
    role="dialog"
    aria-modal="true"
    :aria-label="current.filename ?? $t('attachments.lightbox')"
    class="fixed inset-0 z-50 flex flex-col bg-black/90 text-white"
    @click.self="close"
  >
    <div class="flex items-center gap-3 px-4 py-2 text-sm" @click.self="close">
      <span class="min-w-0 truncate font-medium">
        {{ current.filename ?? $t('attachments.imageN', { n: index + 1 }) }}
      </span>
      <span v-if="sizeText" class="text-white/70">{{ sizeText }}</span>
      <span class="text-white/70">{{ index + 1 }} / {{ items.length }}</span>
      <a
        v-if="current.url !== null"
        :href="current.url"
        target="_blank"
        rel="noopener noreferrer"
        class="ml-auto rounded px-2 py-1 hover:bg-white/10"
      >
        {{ $t('attachments.openNewTab') }}
      </a>
      <span v-else class="ml-auto" />
      <button
        ref="closeBtn"
        type="button"
        data-testid="lightbox-close"
        class="rounded px-2 py-1 text-lg leading-none hover:bg-white/10"
        :aria-label="$t('attachments.close')"
        @click="close"
      >
        ✕
      </button>
    </div>
    <div class="relative flex min-h-0 flex-1 items-center justify-center p-4" @click.self="close">
      <button
        v-if="index > 0"
        type="button"
        class="absolute left-2 rounded-full bg-white/10 px-3 py-2 text-xl hover:bg-white/20"
        :aria-label="$t('attachments.prev')"
        @click="go(-1)"
      >
        ‹
      </button>
      <!-- No URL: deleted by the retention policy (purgedAt set) or links unavailable. -->
      <p v-if="current.url === null" data-test="lightbox-unavailable" class="text-sm text-white/70">
        {{ current.purgedAt !== null ? $t('attachments.purged') : $t('attachments.unavailable') }}
      </p>
      <img
        v-else
        :key="current.id"
        :src="current.url"
        :alt="current.filename ?? $t('attachments.imageN', { n: index + 1 })"
        class="max-h-full max-w-full object-contain"
      />
      <button
        v-if="index < items.length - 1"
        type="button"
        class="absolute right-2 rounded-full bg-white/10 px-3 py-2 text-xl hover:bg-white/20"
        :aria-label="$t('attachments.next')"
        @click="go(1)"
      >
        ›
      </button>
    </div>
  </div>
  </Teleport>
</template>
