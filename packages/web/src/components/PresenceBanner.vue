<script setup lang="ts">
import type { PresenceDto, PresenceMode } from '@sub2api-ticket/shared'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api'

/**
 * Reported every 15 s while the tab is visible; the server forgets a mark 45 s after its last
 * report. A hidden tab does not poll (each report costs D1 queries and a row write): it clears its
 * mark and reports again as soon as it is visible.
 */
const REPORT_INTERVAL_MS = 15_000

const props = defineProps<{ ticketNumber: number; mode: PresenceMode }>()
const others = ref<PresenceDto['others']>([])
const path = () => `/api/agent/tickets/${props.ticketNumber}/presence`
let timer: ReturnType<typeof setInterval> | undefined
let active = true

async function report() {
  try {
    const r = await api<PresenceDto>(path(), {
      method: 'POST',
      body: JSON.stringify({ mode: props.mode }),
    })
    if (active) others.value = Array.isArray(r?.others) ? r.others : []
  } catch {
    // Advisory only: a failed report just leaves the last known state.
  }
}

const hidden = () => document.visibilityState === 'hidden'

function reportIfVisible() {
  if (!hidden()) report()
}

/** Reports now and every REPORT_INTERVAL_MS from now on. */
function start() {
  clearInterval(timer)
  reportIfVisible()
  timer = setInterval(reportIfVisible, REPORT_INTERVAL_MS)
}

/** `keepalive`: the request may outlive a closing tab (pagehide). */
function leave() {
  api(path(), { method: 'DELETE', keepalive: true }).catch(() => {})
}

function onVisibilityChange() {
  if (hidden()) {
    clearInterval(timer)
    leave()
  } else {
    start()
  }
}

onMounted(() => {
  start()
  window.addEventListener('pagehide', leave)
  document.addEventListener('visibilitychange', onVisibilityChange)
})
watch(
  () => props.mode,
  () => reportIfVisible(),
)
onBeforeUnmount(() => {
  active = false
  clearInterval(timer)
  window.removeEventListener('pagehide', leave)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  leave()
})
</script>

<template>
  <div
    v-if="others.length"
    class="card border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
    role="status"
    data-test="presence"
  >
    <p>
      <template v-for="(o, i) in others" :key="o.userId">
        <span v-if="i > 0">{{ $t('presence.separator') }}</span>
        {{ $t('presence.someone', { name: o.name, action: $t(`presence.${o.mode}`) }) }}
      </template>
    </p>
    <p v-if="others.some((o) => o.mode === 'replying')" class="mt-0.5 text-xs">
      {{ $t('presence.replyingHint') }}
    </p>
  </div>
</template>
