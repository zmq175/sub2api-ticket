<script setup lang="ts">
import type { RequesterContextDto } from '@sub2api-ticket/shared'
import { computed, ref, watch } from 'vue'
import { ApiError, api } from '../api'
import { fmtTime, useContextEntries, useErrorText } from '../format'
import type { TicketDto } from '../types'
import { userContext } from '../user-context'

const props = defineProps<{ ticket: TicketDto }>()

const errorText = useErrorText()
const contextEntries = useContextEntries()
const related = computed(() => contextEntries(props.ticket.context))
const result = ref<RequesterContextDto | null>(null)
const error = ref('')
const busy = ref(false)

watch(
  () => props.ticket.number,
  () => {
    result.value = null
    error.value = ''
  },
)

async function loadContext() {
  busy.value = true
  error.value = ''
  try {
    result.value = await api<RequesterContextDto>(
      `/api/agent/tickets/${props.ticket.number}/requester-context`,
    )
  } catch (e) {
    if (e instanceof ApiError && e.code === 'USER_CONTEXT_DISABLED') userContext.disabled = true
    else error.value = errorText(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <aside class="card space-y-3 p-4 text-sm" data-test="requester-panel">
    <h2 class="text-sm font-semibold">{{ $t('requester.title') }}</h2>
    <dl class="space-y-1">
      <div class="flex gap-2">
        <dt class="w-20 shrink-0 text-gray-500">{{ $t('requester.username') }}</dt>
        <dd class="break-all">{{ ticket.requester.username }}</dd>
      </div>
      <div class="flex gap-2">
        <dt class="w-20 shrink-0 text-gray-500">{{ $t('requester.email') }}</dt>
        <dd class="break-all">{{ ticket.requester.email }}</dd>
      </div>
      <div v-if="ticket.requester.sub2apiUserId != null" class="flex gap-2">
        <dt class="w-20 shrink-0 text-gray-500">{{ $t('requester.sub2apiId') }}</dt>
        <dd>{{ ticket.requester.sub2apiUserId }}</dd>
      </div>
      <div v-if="ticket.requester.ticketCount != null" class="flex gap-2">
        <dt class="w-20 shrink-0 text-gray-500">{{ $t('requester.tickets') }}</dt>
        <dd>
          {{
            $t('requester.ticketCounts', {
              total: ticket.requester.ticketCount,
              open: ticket.requester.openCount ?? 0,
            })
          }}
        </dd>
      </div>
    </dl>
    <div class="border-t border-gray-100 pt-3 dark:border-gray-700">
      <h3 class="label">{{ $t('detail.context') }}</h3>
      <dl v-if="related.length" class="space-y-1 text-xs">
        <div v-for="[k, v] in related" :key="k" class="flex gap-2">
          <dt class="w-24 shrink-0 text-gray-500">{{ k }}</dt>
          <dd class="break-all">{{ v }}</dd>
        </div>
      </dl>
      <p v-else class="text-xs text-gray-500">{{ $t('detail.noContext') }}</p>
    </div>
    <div v-if="!userContext.disabled" class="border-t border-gray-100 pt-3 dark:border-gray-700">
      <button
        type="button"
        class="btn-ghost w-full"
        :disabled="busy"
        data-test="user-context"
        @click="loadContext"
      >
        {{ busy ? $t('common.loading') : result ? $t('requester.reloadContext') : $t('requester.loadContext') }}
      </button>
      <p v-if="error" class="error-text mt-1 text-xs" role="alert">{{ error }}</p>
      <template v-if="result">
        <dl class="mt-2 space-y-1 text-xs">
          <div v-for="f in result.fields" :key="f.key" class="flex gap-2" data-test="context-field">
            <dt class="w-24 shrink-0 text-gray-500">{{ f.label }}</dt>
            <dd class="break-all">{{ f.value }}</dd>
          </div>
        </dl>
        <p class="mt-1 text-xs text-gray-400">{{ $t('requester.fetchedAt', { time: fmtTime(result.fetchedAt) }) }}</p>
      </template>
    </div>
  </aside>
</template>
