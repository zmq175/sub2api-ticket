<script setup lang="ts">
import { MAX_BULK, PRIORITIES, TICKET_STATUSES } from '@sub2api-ticket/shared'
import { onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '../api'
import { categories, loadCategories } from '../categories'
import BulkBar from '../components/BulkBar.vue'
import Pager from '../components/Pager.vue'
import TicketTable from '../components/TicketTable.vue'
import { useErrorText } from '../format'
import { loadTags, tags } from '../tags'
import type { AssigneeDto, QueueResult } from '../types'
import { ui } from '../ui'

const VIEWS = ['unassigned', 'mine', 'waiting', 'sla_risk', 'all'] as const

const { t } = useI18n()
const errorText = useErrorText()
const f = reactive({
  view: 'unassigned' as (typeof VIEWS)[number],
  status: '',
  priority: '',
  categoryId: '',
  tag: '',
  /** Local dates (YYYY-MM-DD) from the date inputs; `to` covers the whole day. */
  createdFrom: '',
  createdTo: '',
})
const search = ref('')
const q = ref('')
const page = ref(1)
const data = ref<QueueResult | null>(null)
const error = ref('')
const selected = ref<number[]>([])
const assignees = ref<AssigneeDto[]>([])
const notice = ref('')

/** Start of a local day in ms; `end` gives the last ms of that day. */
function localDay(value: string, end = false): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) return null
  const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + (end ? 1 : 0)).getTime()
  return end ? day - 1 : day
}

async function load() {
  error.value = ''
  try {
    const p = new URLSearchParams({ view: f.view, page: String(page.value), pageSize: '20' })
    if (f.status) p.set('status', f.status)
    if (f.priority) p.set('priority', f.priority)
    if (f.categoryId) p.set('categoryId', f.categoryId)
    if (f.tag) p.set('tag', f.tag)
    const from = localDay(f.createdFrom)
    const to = localDay(f.createdTo, true)
    if (from != null) p.set('createdFrom', String(from))
    if (to != null) p.set('createdTo', String(to))
    if (q.value) p.set('q', q.value)
    data.value = await api<QueueResult>(`/api/agent/tickets?${p}`)
  } catch (e) {
    error.value = errorText(e)
  }
}

function runSearch() {
  q.value = search.value.trim()
}

watch(
  [
    () => f.view,
    () => f.status,
    () => f.priority,
    () => f.categoryId,
    () => f.tag,
    () => f.createdFrom,
    () => f.createdTo,
    q,
  ],
  () => {
    selected.value = []
    notice.value = ''
    page.value = 1
    load()
  },
)
watch(page, () => {
  selected.value = []
  load()
})

/** Failed tickets stay selected so the action can be retried or changed. */
function bulkDone(r: { ok: number; failed: number[] }) {
  selected.value = r.failed
  notice.value = r.ok ? t('bulk.done', { n: r.ok }) : ''
  load()
  loadTags(true).catch(() => {}) // "add tag" may have created one
}

onMounted(() => {
  loadCategories().catch(() => {})
  loadTags().catch(() => {})
  api<AssigneeDto[]>('/api/agent/assignees').then(
    (a) => {
      assignees.value = a
    },
    () => {}, // only the bulk "assign" list needs it
  )
  load()
})
</script>

<template>
  <section>
    <h1 class="mb-4 text-xl font-semibold">{{ $t('agent.queue') }}</h1>
    <div class="mb-4 flex flex-wrap gap-1 border-b border-gray-200 dark:border-gray-700">
      <button
        v-for="v in VIEWS"
        :key="v"
        class="-mb-px border-b-2 px-3 py-2 text-sm"
        :class="
          f.view === v
            ? 'border-primary font-medium text-primary'
            : 'border-transparent text-gray-500 hover:text-gray-800 dark:hover:text-gray-200'
        "
        :data-test="`view-${v}`"
        @click="f.view = v"
      >
        {{ $t(`agent.view.${v}`) }}
        <span class="ml-1 rounded-full bg-gray-200 px-1.5 text-xs dark:bg-gray-700">
          {{ data?.counts[v] ?? '–' }}
        </span>
      </button>
    </div>
    <div class="mb-4 flex flex-wrap gap-2">
      <form class="flex gap-2" @submit.prevent="runSearch">
        <input
          v-model="search"
          class="input w-64"
          maxlength="100"
          :placeholder="$t('agent.searchPlaceholder')"
        />
        <button class="btn-ghost">{{ $t('common.search') }}</button>
      </form>
      <select v-model="f.status" class="input w-auto">
        <option value="">{{ $t('agent.allStatuses') }}</option>
        <option v-for="s in TICKET_STATUSES" :key="s" :value="s">{{ $t(`status.${s}`) }}</option>
      </select>
      <select v-model="f.priority" class="input w-auto">
        <option value="">{{ $t('agent.allPriorities') }}</option>
        <option v-for="p in PRIORITIES" :key="p" :value="p">{{ $t(`priority.${p}`) }}</option>
      </select>
      <select v-model="f.categoryId" class="input w-auto">
        <option value="">{{ $t('agent.allCategories') }}</option>
        <option v-for="c in categories" :key="c.id" :value="c.id">
          {{ ui.locale === 'zh-CN' ? c.nameZh : c.nameEn }}
        </option>
      </select>
      <select v-model="f.tag" class="input w-auto" :aria-label="$t('tags.label')" data-test="filter-tag">
        <option value="">{{ $t('agent.allTags') }}</option>
        <option v-for="tag in tags" :key="tag.id" :value="tag.name">{{ tag.name }}</option>
      </select>
      <label class="flex items-center gap-1 text-sm text-gray-500">
        {{ $t('agent.createdFrom') }}
        <input v-model="f.createdFrom" type="date" class="input w-auto" data-test="filter-from" />
      </label>
      <label class="flex items-center gap-1 text-sm text-gray-500">
        {{ $t('agent.createdTo') }}
        <input v-model="f.createdTo" type="date" class="input w-auto" data-test="filter-to" />
      </label>
    </div>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <p v-if="notice" role="status" class="mb-3 text-sm text-green-700 dark:text-green-300">{{ notice }}</p>
    <BulkBar
      v-if="selected.length"
      :numbers="selected"
      :assignees="assignees"
      @done="bulkDone"
      @clear="selected = []"
    />
    <p v-if="!data && !error" class="text-gray-500">{{ $t('common.loading') }}</p>
    <template v-else-if="data">
      <p v-if="!data.items.length" class="card p-8 text-center text-gray-500">
        {{ $t('common.empty') }}
      </p>
      <template v-else>
        <TicketTable
          v-model:selected="selected"
          :items="data.items"
          :categories="categories"
          agent
          selectable
          :max="MAX_BULK"
        />
        <Pager v-model:page="page" :page-size="data.pageSize" :total="data.total" />
      </template>
    </template>
  </section>
</template>
