<script setup lang="ts">
import { TICKET_STATUSES } from '@sub2api-ticket/shared'
import { onMounted, ref, watch } from 'vue'
import { api } from '../api'
import { categories, loadCategories } from '../categories'
import Icon from '../components/Icon.vue'
import PageHeader from '../components/PageHeader.vue'
import Pager from '../components/Pager.vue'
import TicketTable from '../components/TicketTable.vue'
import { useErrorText } from '../format'
import type { Paged, TicketDto } from '../types'

const errorText = useErrorText()
const status = ref<string>('')
const page = ref(1)
const pageSize = 20
const data = ref<Paged<TicketDto> | null>(null)
const error = ref('')
const loading = ref(false)

async function load() {
  loading.value = true
  error.value = ''
  try {
    const q = new URLSearchParams({ page: String(page.value), pageSize: String(pageSize) })
    if (status.value) q.set('status', status.value)
    data.value = await api<Paged<TicketDto>>(`/api/tickets?${q}`)
  } catch (e) {
    error.value = errorText(e)
  } finally {
    loading.value = false
  }
}

watch(status, () => {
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
    <PageHeader :title="$t('nav.myTickets')" :description="$t('tickets.myDescription')">
      <RouterLink to="/new" class="btn-primary">
        <Icon name="plus" />
        {{ $t('tickets.new') }}
      </RouterLink>
    </PageHeader>
    <div
      class="mb-4 inline-flex max-w-full gap-1 overflow-x-auto rounded-xl bg-gray-100 p-1 text-sm dark:bg-dark-800"
      role="group"
      data-test="status-filter"
    >
      <button
        v-for="s in ['', ...TICKET_STATUSES]"
        :key="s"
        type="button"
        class="shrink-0 rounded-lg px-3 py-1.5 font-medium whitespace-nowrap transition-colors"
        :class="
          status === s
            ? 'bg-white text-gray-900 shadow-sm dark:bg-dark-700 dark:text-white'
            : 'text-gray-500 hover:text-gray-800 dark:text-dark-400 dark:hover:text-gray-200'
        "
        :aria-pressed="status === s"
        @click="status = s"
      >
        {{ s ? $t(s === 'waiting_user' ? 'tickets.needsReply' : `status.${s}`) : $t('common.all') }}
      </button>
    </div>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <div v-if="loading && !data" class="card divide-y divide-gray-100 dark:divide-dark-700/60">
      <div v-for="n in 3" :key="n" class="space-y-2 px-5 py-4">
        <div class="h-4 w-2/5 animate-pulse rounded bg-gray-200 dark:bg-dark-700" />
        <div class="h-3 w-1/4 animate-pulse rounded bg-gray-100 dark:bg-dark-700/60" />
      </div>
      <span class="sr-only">{{ $t('common.loading') }}</span>
    </div>
    <template v-else-if="data">
      <div v-if="!data.items.length" class="card flex flex-col items-center px-6 py-14 text-center">
        <span
          class="mb-4 flex size-14 items-center justify-center rounded-2xl bg-primary-soft text-primary-ink dark:bg-primary/15 dark:text-primary-ink-dark"
        >
          <Icon name="inbox" :size="26" />
        </span>
        <template v-if="status">
          <p class="text-base font-semibold text-gray-900 dark:text-white">
            {{ $t('tickets.emptyFiltered') }}
          </p>
          <button type="button" class="btn-secondary mt-5" @click="status = ''">
            {{ $t('tickets.showAll') }}
          </button>
        </template>
        <template v-else>
          <p class="text-base font-semibold text-gray-900 dark:text-white">
            {{ $t('tickets.empty') }}
          </p>
          <p class="mt-1.5 max-w-sm text-sm text-gray-500 dark:text-dark-400">
            {{ $t('tickets.emptyBody') }}
          </p>
        </template>
      </div>
      <template v-else>
        <TicketTable :items="data.items" :categories="categories" />
        <Pager v-model:page="page" :page-size="data.pageSize" :total="data.total" />
      </template>
    </template>
  </section>
</template>
