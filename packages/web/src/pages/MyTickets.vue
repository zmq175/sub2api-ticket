<script setup lang="ts">
import { TICKET_STATUSES } from '@sub2api-ticket/shared'
import { onMounted, ref, watch } from 'vue'
import { api } from '../api'
import { categories, loadCategories } from '../categories'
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
    <div class="mb-4 flex flex-wrap items-center gap-3">
      <h1 class="text-xl font-semibold">{{ $t('nav.myTickets') }}</h1>
      <RouterLink to="/new" class="btn-primary ml-auto">{{ $t('tickets.new') }}</RouterLink>
    </div>
    <div class="mb-4 flex flex-wrap gap-1 text-sm">
      <button
        v-for="s in ['', ...TICKET_STATUSES]"
        :key="s"
        class="rounded-full px-3 py-1"
        :class="
          status === s
            ? 'bg-primary text-white'
            : 'bg-gray-200 text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-200'
        "
        @click="status = s"
      >
        {{ s ? $t(`status.${s}`) : $t('common.all') }}
      </button>
    </div>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <p v-if="loading && !data" class="text-gray-500">{{ $t('common.loading') }}</p>
    <template v-else-if="data">
      <p v-if="!data.items.length" class="card p-8 text-center text-gray-500">
        {{ $t('tickets.empty') }}
      </p>
      <template v-else>
        <TicketTable :items="data.items" :categories="categories" />
        <Pager v-model:page="page" :page-size="data.pageSize" :total="data.total" />
      </template>
    </template>
  </section>
</template>
