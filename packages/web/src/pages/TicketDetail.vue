<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { api } from '../api'
import { categories, categoryName, loadCategories } from '../categories'
import MessageTimeline from '../components/MessageTimeline.vue'
import PriorityBadge from '../components/PriorityBadge.vue'
// biome-ignore lint/style/useImportType: ReplyBox is used as a component in the template (Biome only sees the type usage)
import ReplyBox, { type ReplyPayload } from '../components/ReplyBox.vue'
import StaffPanel from '../components/StaffPanel.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { fmtTime, useErrorText } from '../format'
import type { AssigneeDto, MessageDto, TicketDto } from '../types'

const route = useRoute()
const { t } = useI18n()
const errorText = useErrorText()

const agentMode = computed(() => route.path.startsWith('/agent'))
const number = computed(() => String(route.params.number))
const ticket = ref<TicketDto | null>(null)
const messages = ref<MessageDto[]>([])
const assignees = ref<AssigneeDto[]>([])
const error = ref('')
const busy = ref(false)
const replyBox = ref<InstanceType<typeof ReplyBox> | null>(null)

async function load() {
  try {
    const base = agentMode.value ? '/api/agent/tickets' : '/api/tickets'
    const r = await api<{ ticket: TicketDto; messages: MessageDto[] }>(`${base}/${number.value}`)
    ticket.value = r.ticket
    messages.value = r.messages
  } catch (e) {
    error.value = errorText(e)
  }
}

async function reply(p: ReplyPayload) {
  busy.value = true
  error.value = ''
  try {
    await api(`/api/tickets/${number.value}/messages`, {
      method: 'POST',
      body: JSON.stringify(p),
    })
    replyBox.value?.reset()
    await load()
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

async function closeTicket() {
  if (!window.confirm(t('detail.closeConfirm'))) return
  busy.value = true
  error.value = ''
  try {
    await api(`/api/tickets/${number.value}/close`, { method: 'POST' })
    await load()
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

// Signed image URLs expire after ~10-15 minutes; refetch the ticket for fresh ones. At most one
// automatic refresh per 5 minutes (a broken image must not cause a reload loop); a newly opened
// ticket starts over.
const AUTO_REFRESH_INTERVAL_MS = 5 * 60_000
let lastAutoRefresh = Number.NEGATIVE_INFINITY
async function onExpired() {
  const now = Date.now()
  if (now - lastAutoRefresh < AUTO_REFRESH_INTERVAL_MS) return
  lastAutoRefresh = now
  await load()
}

onMounted(async () => {
  loadCategories().catch(() => {})
  if (agentMode.value) {
    api<AssigneeDto[]>('/api/agent/assignees')
      .then((a) => {
        assignees.value = a
      })
      .catch((e) => {
        error.value = errorText(e)
      })
  }
  await load()
})
watch(number, () => {
  lastAutoRefresh = Number.NEGATIVE_INFINITY
  return load()
})

const isClosed = computed(() => ticket.value?.status === 'closed')
const CONTEXT_LABELS = new Set(['apiKeyName', 'group', 'model', 'requestId', 'occurredAt'])
const contextEntries = computed(() =>
  Object.entries(ticket.value?.context ?? {}).map(([k, v]) => [
    CONTEXT_LABELS.has(k) ? t(`newTicket.${k}`) : k,
    k === 'occurredAt' && typeof v === 'number' ? fmtTime(v) : String(v),
  ]),
)
</script>

<template>
  <section>
    <RouterLink :to="agentMode ? '/agent' : '/'" class="text-sm text-gray-500 hover:text-primary">
      ← {{ $t('detail.back') }}
    </RouterLink>
    <p v-if="error" class="error-text my-3">{{ error }}</p>
    <p v-if="!ticket && !error" class="mt-4 text-gray-500">{{ $t('common.loading') }}</p>
    <div v-if="ticket" class="mt-3 grid gap-4" :class="agentMode ? 'lg:grid-cols-[1fr_18rem]' : ''">
      <div class="min-w-0 space-y-4">
        <header class="card p-4">
          <div class="flex flex-wrap items-start gap-2">
            <h1 class="text-lg font-semibold">
              <span class="text-gray-400">{{ ticket.numberLabel }}</span> {{ ticket.subject }}
            </h1>
            <button
              v-if="!agentMode && !isClosed"
              class="btn-danger ml-auto"
              :disabled="busy"
              @click="closeTicket"
            >
              {{ $t('detail.closeTicket') }}
            </button>
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-3 text-sm text-gray-500 dark:text-gray-400">
            <StatusBadge :status="ticket.status" />
            <PriorityBadge :priority="ticket.priority" />
            <span>{{ categoryName(ticket.categoryId, categories) }}</span>
            <span>{{ ticket.requester.username }} · {{ ticket.requester.email }}</span>
            <span>{{ $t('detail.createdAt') }} {{ fmtTime(ticket.createdAt) }}</span>
          </div>
          <dl
            v-if="contextEntries.length"
            class="mt-3 grid gap-x-4 gap-y-1 border-t border-gray-100 pt-3 text-xs sm:grid-cols-2 dark:border-gray-700"
          >
            <div v-for="[k, v] in contextEntries" :key="k" class="flex gap-2">
              <dt class="text-gray-500">{{ k }}</dt>
              <dd class="break-all">{{ v }}</dd>
            </div>
          </dl>
        </header>
        <MessageTimeline :messages="messages" @expired="onExpired" />
        <p v-if="isClosed" class="card p-4 text-center text-sm text-gray-500">
          {{ $t('detail.closedNotice') }}
        </p>
        <ReplyBox v-else ref="replyBox" :staff="agentMode" :busy="busy" @submit="reply" />
      </div>
      <StaffPanel
        v-if="agentMode"
        :ticket="ticket"
        :categories="categories"
        :assignees="assignees"
        @updated="load"
      />
    </div>
  </section>
</template>
