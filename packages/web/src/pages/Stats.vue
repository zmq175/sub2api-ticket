<script setup lang="ts">
import { STATS_DAYS, type StatsDto } from '@sub2api-ticket/shared'
import { computed, onMounted, ref, watch } from 'vue'
import { api, downloadFile } from '../api'
import { useErrorText, useMinutesText } from '../format'

type Days = (typeof STATS_DAYS)[number]
const DAY_OPTIONS: readonly Days[] = STATS_DAYS
const errorText = useErrorText()
const minutesText = useMinutesText()

const days = ref<Days>(30)
const stats = ref<StatsDto | null>(null)
const error = ref('')
const loading = ref(false)
const exporting = ref(false)
/** Ignore answers to a range the user has already switched away from. */
let seq = 0

async function load() {
  const mine = ++seq
  loading.value = true
  error.value = ''
  try {
    const s = await api<StatsDto>(`/api/stats?days=${days.value}`)
    if (mine === seq) stats.value = s
  } catch (e) {
    if (mine === seq) error.value = errorText(e)
  } finally {
    if (mine === seq) loading.value = false
  }
}

async function exportCsv(kind: 'daily' | 'agents') {
  exporting.value = true
  error.value = ''
  try {
    await downloadFile(
      `/api/stats.csv?days=${days.value}&kind=${kind}`,
      `stats-${kind}-${days.value}d.csv`,
    )
  } catch (e) {
    error.value = errorText(e)
  } finally {
    exporting.value = false
  }
}

/** `*MetPct` is already a percentage (0–100, one decimal). */
const pct = (v: number | null) => (v == null ? '—' : `${Math.round(v * 10) / 10}%`)
const dailyMax = computed(() =>
  Math.max(1, ...(stats.value?.daily ?? []).flatMap((d) => [d.created, d.resolved])),
)
const ratingMax = computed(() => Math.max(1, ...(stats.value?.satisfaction.distribution ?? [])))
const barHeight = (n: number) => `${(n / dailyMax.value) * 100}%`

watch(days, load)
onMounted(load)
</script>

<template>
  <section class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h1 class="page-title">{{ $t('stats.title') }}</h1>
      <div class="flex flex-wrap gap-2">
        <div class="inline-flex overflow-hidden rounded-lg border border-gray-300 dark:border-dark-600" role="group">
          <button
            v-for="n in DAY_OPTIONS"
            :key="n"
            type="button"
            class="px-3 py-1.5 text-sm"
            :class="n === days ? 'bg-primary text-white' : 'text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-dark-700'"
            :aria-pressed="n === days"
            :data-test="`days-${n}`"
            @click="days = n"
          >
            {{ $t('stats.days', { n }) }}
          </button>
        </div>
        <button type="button" class="btn-ghost" data-test="export-daily" :disabled="exporting" @click="exportCsv('daily')">
          {{ $t('stats.exportDaily') }}
        </button>
        <button type="button" class="btn-ghost" data-test="export-agents" :disabled="exporting" @click="exportCsv('agents')">
          {{ $t('stats.exportAgents') }}
        </button>
      </div>
    </div>

    <p v-if="error" class="error-text">{{ error }}</p>
    <p
      v-if="stats?.truncated"
      role="status"
      data-test="truncated"
      class="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200"
    >
      {{ $t('stats.truncated') }}
    </p>

    <template v-if="stats">
      <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div v-for="k in (['firstResponse', 'resolution'] as const)" :key="k" class="card p-4">
          <h2 class="text-sm text-gray-500">{{ $t(`stats.${k}`) }}</h2>
          <p class="mt-1">
            <span class="mr-1 text-xs text-gray-500">{{ $t('stats.median') }}</span>
            <span class="text-2xl font-semibold" :data-test="`${k}-median`">
              {{ minutesText(stats[k].medianMin) }}
            </span>
          </p>
          <p class="text-xs text-gray-500">
            {{ $t('stats.p90') }} {{ minutesText(stats[k].p90Min) }} ·
            {{ $t('stats.tickets', { n: stats[k].count }) }}
          </p>
        </div>
        <div class="card p-4">
          <h2 class="text-sm text-gray-500">{{ $t('stats.sla') }}</h2>
          <p class="mt-1 text-sm">
            {{ $t('stats.slaFirstResponse') }}
            <span class="text-lg font-semibold" data-test="sla-first">{{ pct(stats.sla.firstResponseMetPct) }}</span>
          </p>
          <p class="text-sm">
            {{ $t('stats.slaResolution') }}
            <span class="text-lg font-semibold" data-test="sla-resolve">{{ pct(stats.sla.resolutionMetPct) }}</span>
          </p>
        </div>
        <div class="card p-4">
          <h2 class="text-sm text-gray-500">{{ $t('stats.satisfaction') }}</h2>
          <p class="mt-1 text-2xl font-semibold" data-test="satisfaction-avg">
            {{ stats.satisfaction.avg == null ? '—' : stats.satisfaction.avg.toFixed(2) }}
            <span class="text-xs font-normal text-gray-500">{{ $t('stats.ratings', { n: stats.satisfaction.count }) }}</span>
          </p>
          <div class="mt-2 space-y-0.5">
            <div
              v-for="(n, i) in stats.satisfaction.distribution"
              :key="i"
              class="flex items-center gap-2 text-xs"
            >
              <span class="w-3 text-gray-500">{{ i + 1 }}</span>
              <span class="h-2 flex-1 rounded bg-gray-100 dark:bg-dark-700">
                <span class="block h-2 rounded bg-primary" :style="{ width: `${(n / ratingMax) * 100}%` }" />
              </span>
              <span class="w-8 text-right text-gray-500">{{ n }}</span>
            </div>
          </div>
        </div>
      </div>
      <p class="text-xs text-gray-500">{{ $t('stats.naturalTime') }}</p>

      <div class="card p-4">
        <div class="mb-2 flex items-center justify-between">
          <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ $t('stats.daily') }}</h2>
          <div class="flex gap-3 text-xs text-gray-500">
            <span class="flex items-center gap-1"><span class="inline-block h-2 w-2 rounded-sm bg-primary" />{{ $t('stats.created') }}</span>
            <span class="flex items-center gap-1"><span class="inline-block h-2 w-2 rounded-sm bg-gray-400" />{{ $t('stats.resolved') }}</span>
          </div>
        </div>
        <div class="flex h-40 items-end gap-px" data-test="daily-chart">
          <div
            v-for="d in stats.daily"
            :key="d.date"
            class="flex h-full min-w-0 flex-1 items-end justify-center gap-px"
            :title="`${d.date}: ${$t('stats.created')} ${d.created}, ${$t('stats.resolved')} ${d.resolved}`"
          >
            <span class="w-1/2 max-w-3 rounded-t-sm bg-primary" :style="{ height: barHeight(d.created) }" />
            <span class="w-1/2 max-w-3 rounded-t-sm bg-gray-400" :style="{ height: barHeight(d.resolved) }" />
          </div>
        </div>
        <div v-if="stats.daily.length" class="mt-1 flex justify-between text-xs text-gray-500">
          <span>{{ stats.daily[0]?.date }}</span>
          <span>{{ stats.daily[stats.daily.length - 1]?.date }}</span>
        </div>
        <table class="sr-only">
          <thead>
            <tr><th>{{ $t('stats.date') }}</th><th>{{ $t('stats.created') }}</th><th>{{ $t('stats.resolved') }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="d in stats.daily" :key="d.date"><td>{{ d.date }}</td><td>{{ d.created }}</td><td>{{ d.resolved }}</td></tr>
          </tbody>
        </table>
      </div>

      <div class="card overflow-x-auto">
        <h2 class="px-4 pt-4 text-sm font-semibold">{{ $t('stats.agents') }}</h2>
        <table class="w-full text-left text-sm">
          <thead class="border-b border-gray-200 text-xs text-gray-500 dark:border-dark-700">
            <tr>
              <th class="px-4 py-2 font-medium">{{ $t('stats.agent') }}</th>
              <th class="px-4 py-2 text-right font-medium">{{ $t('stats.openAssigned') }}</th>
              <th class="px-4 py-2 text-right font-medium">{{ $t('stats.resolvedCount') }}</th>
              <th class="px-4 py-2 text-right font-medium">{{ $t('stats.frMedian') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="a in stats.agents"
              :key="a.userId"
              data-test="agent-row"
              class="border-b border-gray-100 last:border-0 dark:border-dark-700/50"
            >
              <td class="px-4 py-2">{{ a.name }}</td>
              <td class="px-4 py-2 text-right">{{ a.openAssigned }}</td>
              <td class="px-4 py-2 text-right">{{ a.resolved }}</td>
              <td class="px-4 py-2 text-right">{{ minutesText(a.firstResponseMedianMin) }}</td>
            </tr>
            <tr v-if="!stats.agents.length">
              <td colspan="4" class="px-4 py-8 text-center text-gray-500">{{ $t('common.empty') }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <p v-else-if="loading" class="text-sm text-gray-500">{{ $t('common.loading') }}</p>
  </section>
</template>
