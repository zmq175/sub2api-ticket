<script setup lang="ts">
import type { SlaState, TicketSlaDto } from '@sub2api-ticket/shared'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { fmtTime, useMinutesText } from '../format'
import { nextDue } from '../sla'

const props = defineProps<{
  sla?: TicketSlaDto
  /** Needed for the countdown: picks the first-response or the resolution deadline. */
  firstResponseAt?: number | null
  /** Show the remaining (or overdue) time, refreshed every minute. */
  countdown?: boolean
}>()

const TONES: Record<SlaState, string> = {
  none: 'bg-gray-100 text-gray-600 dark:bg-dark-700 dark:text-gray-300',
  ok: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  at_risk: 'bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100',
  breached: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  paused: 'bg-gray-100 text-gray-600 dark:bg-dark-700 dark:text-gray-300',
  met: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
}

const { t } = useI18n()
const minutesText = useMinutesText()
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  if (props.countdown) timer = setInterval(() => (now.value = Date.now()), 60_000)
})
onBeforeUnmount(() => clearInterval(timer))

/** While paused only the resolution clock stops: a pending first response keeps counting. */
const due = computed(() => {
  const next = nextDue(props.sla, props.firstResponseAt ?? null)
  return props.sla?.state === 'paused' && next?.target !== 'first_response' ? null : next
})
/** Whole minutes left (rounded up) or overdue (rounded down). */
const dueText = computed(() => {
  if (!due.value) return ''
  const ms = due.value.at - now.value
  return ms >= 0
    ? t('slaBadge.remaining', { time: minutesText(Math.ceil(ms / 60_000)) })
    : t('slaBadge.overdue', { time: minutesText(Math.floor(-ms / 60_000)) })
})
</script>

<template>
  <div
    v-if="sla && countdown"
    class="flex flex-wrap items-center gap-2 text-sm"
    data-test="sla-countdown"
    :data-state="sla.state"
  >
    <span
      class="rounded-full px-2 py-0.5 text-xs font-medium"
      :class="TONES[sla.state]"
      data-test="sla-badge"
      :data-state="sla.state"
      >{{ $t(`slaBadge.state.${sla.state}`) }}</span
    >
    <span v-if="due" :title="fmtTime(due.at)">
      <span class="text-gray-500 dark:text-dark-400">{{ $t(`slaBadge.target.${due.target}`) }}</span>
      {{ dueText }}
    </span>
    <span v-if="sla.state === 'paused'" class="text-gray-500 dark:text-dark-400" data-test="sla-paused">
      {{ $t('slaBadge.pausedHint') }}
    </span>
  </div>
  <span
    v-else-if="sla"
    class="whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium"
    :class="TONES[sla.state]"
    data-test="sla-badge"
    :data-state="sla.state"
    >{{ $t(`slaBadge.state.${sla.state}`) }}</span
  >
</template>
