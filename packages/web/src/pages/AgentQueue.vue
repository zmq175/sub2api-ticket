<script setup lang="ts">
import { PRIORITIES, TICKET_STATUSES } from '@sub2api-ticket/shared'
import { onMounted, reactive, ref, watch } from 'vue'
import { api } from '../api'
import { categories, loadCategories } from '../categories'
import Pager from '../components/Pager.vue'
import TicketTable from '../components/TicketTable.vue'
import { useErrorText } from '../format'
import type { QueueResult } from '../types'
import { ui } from '../ui'

const VIEWS = ['unassigned', 'mine', 'waiting', 'all'] as const

const errorText = useErrorText()
const f = reactive({
  view: 'unassigned' as (typeof VIEWS)[number],
  status: '',
  priority: '',
  categoryId: '',
})
const search = ref('')
const q = ref('')
const page = ref(1)
const data = ref<QueueResult | null>(null)
const error = ref('')

async function load() {
  error.value = ''
  try {
    const p = new URLSearchParams({ view: f.view, page: String(page.value), pageSize: '20' })
    if (f.status) p.set('status', f.status)
    if (f.priority) p.set('priority', f.priority)
    if (f.categoryId) p.set('categoryId', f.categoryId)
    if (q.value) p.set('q', q.value)
    data.value = await api<QueueResult>(`/api/agent/tickets?${p}`)
  } catch (e) {
    error.value = errorText(e)
  }
}

function runSearch() {
  q.value = search.value.trim()
}

watch([() => f.view, () => f.status, () => f.priority, () => f.categoryId, q], () => {
  page.value = 1
  load()
})
watch(page, load)
onMounted(() => {
  loadCategories().catch(() => {})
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
    </div>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <p v-if="!data && !error" class="text-gray-500">{{ $t('common.loading') }}</p>
    <template v-else-if="data">
      <p v-if="!data.items.length" class="card p-8 text-center text-gray-500">
        {{ $t('common.empty') }}
      </p>
      <template v-else>
        <TicketTable :items="data.items" :categories="categories" agent />
        <Pager v-model:page="page" :page-size="data.pageSize" :total="data.total" />
      </template>
    </template>
  </section>
</template>
