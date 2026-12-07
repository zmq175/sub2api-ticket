<script setup lang="ts">
import { OUTBOX_STATUSES, type OutboxDto, type ResendFailedDto } from '@sub2api-ticket/shared'
import { onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '../api'
import Pager from '../components/Pager.vue'
import { fmtTime, useErrorText } from '../format'

const { t } = useI18n()
const errorText = useErrorText()
const PAGE_SIZE = 20
const items = ref<OutboxDto[]>([])
const total = ref(0)
const page = ref(1)
const status = ref('')
const error = ref('')
const busyId = ref('')
const bulkBusy = ref(false)
const bulkResult = ref('')

async function load() {
  error.value = ''
  const q = new URLSearchParams()
  if (status.value) q.set('status', status.value)
  q.set('page', String(page.value))
  q.set('pageSize', String(PAGE_SIZE))
  try {
    const r = await api<{ items: OutboxDto[]; total: number }>(`/api/admin/email/outbox?${q}`)
    items.value = r.items
    total.value = r.total
  } catch (e) {
    error.value = errorText(e)
  }
}

async function resend(row: OutboxDto) {
  busyId.value = row.id
  error.value = ''
  try {
    const next = await api<OutboxDto>(`/api/admin/email/outbox/${row.id}/resend`, {
      method: 'POST',
    })
    const i = items.value.findIndex((x) => x.id === row.id)
    if (i >= 0) items.value[i] = next
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busyId.value = ''
  }
}

/** Re-queues every failed mail (the server caps one call; click again for more). */
async function resendFailed() {
  if (!window.confirm(t('emailOutbox.resendFailedConfirm'))) return
  bulkBusy.value = true
  bulkResult.value = ''
  error.value = ''
  try {
    const r = await api<ResendFailedDto>('/api/admin/email/outbox/resend-failed', {
      method: 'POST',
    })
    bulkResult.value = t('emailOutbox.resendFailedDone', { n: r.count })
    await load()
  } catch (e) {
    error.value = errorText(e)
  } finally {
    bulkBusy.value = false
  }
}

watch(status, () => {
  if (page.value !== 1) page.value = 1
  else load()
})
watch(page, load)
onMounted(load)
</script>

<template>
  <section class="mx-auto max-w-6xl">
    <div class="mb-4 flex flex-wrap items-center gap-3">
      <h1 class="text-xl font-semibold">{{ $t('emailOutbox.title') }}</h1>
      <button
        type="button"
        class="btn-ghost ml-auto"
        data-test="resend-failed"
        :disabled="bulkBusy"
        @click="resendFailed"
      >
        {{ $t('emailOutbox.resendFailed') }}
      </button>
      <label class="flex items-center gap-2 text-sm">
        <span class="text-gray-500">{{ $t('emailOutbox.status') }}</span>
        <select id="outbox-status" v-model="status" class="input w-auto">
          <option value="">{{ $t('common.all') }}</option>
          <option v-for="s in OUTBOX_STATUSES" :key="s" :value="s">
            {{ $t(`emailOutbox.statusLabel.${s}`) }}
          </option>
        </select>
      </label>
    </div>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <p
      v-if="bulkResult"
      role="status"
      data-test="resend-failed-result"
      class="mb-3 rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800 dark:bg-teal-950 dark:text-teal-300"
    >{{ bulkResult }}</p>
    <div class="card overflow-x-auto">
      <table class="w-full text-left text-sm">
        <thead class="border-b border-gray-100 text-xs text-gray-500 dark:border-gray-700">
          <tr>
            <th class="px-3 py-2">{{ $t('emailOutbox.time') }}</th>
            <th class="px-3 py-2">{{ $t('emailOutbox.to') }}</th>
            <th class="px-3 py-2">{{ $t('emailOutbox.subject') }}</th>
            <th class="px-3 py-2">{{ $t('emailOutbox.status') }}</th>
            <th class="px-3 py-2">{{ $t('emailOutbox.attempts') }}</th>
            <th class="px-3 py-2">{{ $t('emailOutbox.lastError') }}</th>
            <th class="px-3 py-2" />
          </tr>
        </thead>
        <tbody>
          <tr v-if="!items.length">
            <td colspan="7" class="px-3 py-6 text-center text-gray-500">{{ $t('common.empty') }}</td>
          </tr>
          <tr
            v-for="r in items"
            :key="r.id"
            class="border-b border-gray-100 last:border-0 dark:border-gray-700/50"
          >
            <td class="whitespace-nowrap px-3 py-2">{{ fmtTime(r.createdAt) }}</td>
            <td class="px-3 py-2">{{ r.toEmail }}</td>
            <td class="px-3 py-2">{{ r.subject }}</td>
            <td class="px-3 py-2">{{ $t(`emailOutbox.statusLabel.${r.status}`) }}</td>
            <td class="px-3 py-2">{{ r.attempts }}</td>
            <td class="max-w-xs break-words px-3 py-2 text-xs text-red-600 dark:text-red-400">
              {{ r.lastError }}
            </td>
            <td class="px-3 py-2">
              <button
                v-if="r.status === 'failed'"
                class="btn-ghost"
                data-test="resend"
                :disabled="busyId === r.id"
                @click="resend(r)"
              >
                {{ $t('emailOutbox.resend') }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <Pager v-model:page="page" :page-size="PAGE_SIZE" :total="total" />
  </section>
</template>
