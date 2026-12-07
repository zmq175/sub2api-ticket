<script setup lang="ts">
import type { PresenceDto, PresenceMode } from '@sub2api-ticket/shared'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api'

/** Reported every 15 s; the server forgets a mark 45 s after its last report. */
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

/** `keepalive`: the request may outlive a closing tab (pagehide). */
function leave() {
  api(path(), { method: 'DELETE', keepalive: true }).catch(() => {})
}

onMounted(() => {
  report()
  timer = setInterval(report, REPORT_INTERVAL_MS)
  window.addEventListener('pagehide', leave)
})
watch(
  () => props.mode,
  () => report(),
)
onBeforeUnmount(() => {
  active = false
  clearInterval(timer)
  window.removeEventListener('pagehide', leave)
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
