<script setup lang="ts">
import type { RequesterPrefsDto } from '@sub2api-ticket/shared'
import { computed, inject, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { api } from '../api'
import { auth, isStaff } from '../auth'
import type { CannedValues } from '../canned'
import { categories, categoryName, loadCategories } from '../categories'
import Icon from '../components/Icon.vue'
import MessageTimeline from '../components/MessageTimeline.vue'
import PresenceBanner from '../components/PresenceBanner.vue'
import PriorityBadge from '../components/PriorityBadge.vue'
import RatingWidget from '../components/RatingWidget.vue'
// biome-ignore lint/style/useImportType: ReplyBox is used as a component in the template (Biome only sees the type usage)
import ReplyBox, { type ReplyPayload } from '../components/ReplyBox.vue'
import RequesterPanel from '../components/RequesterPanel.vue'
import StaffPanel from '../components/StaffPanel.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { fmtTime, useContextEntries, useErrorText } from '../format'
import { FAB_SAFE } from '../shell'
import type { AssigneeDto, MessageDto, TicketDto } from '../types'

const route = useRoute()
const { t } = useI18n()
const errorText = useErrorText()

const agentMode = computed(() => route.path.startsWith('/agent'))
const scoped = computed(() => !!auth.scope)
const fabSafe = inject(FAB_SAFE, ref(false))
const showStaffPanel = computed(() => agentMode.value && !scoped.value)
// Email preference of the requester: shared by all tickets; not for staff or link sessions.
const showEmailToggle = computed(() => !agentMode.value && !scoped.value && !isStaff())
const notifyReplies = ref(true)
const notifyReady = ref(false)
const notifyBusy = ref(false)

async function loadNotify() {
  try {
    const r = await api<RequesterPrefsDto>('/api/me/notifications')
    notifyReplies.value = r.replies
    notifyReady.value = true
  } catch {
    // The toggle is optional: without it the page works as before.
  }
}

async function setNotify(value: boolean) {
  const previous = notifyReplies.value
  notifyReplies.value = value
  notifyBusy.value = true
  try {
    await api('/api/me/notifications', { method: 'PUT', body: JSON.stringify({ replies: value }) })
  } catch (e) {
    notifyReplies.value = previous
    error.value = errorText(e)
  } finally {
    notifyBusy.value = false
  }
}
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

async function reopen() {
  busy.value = true
  error.value = ''
  try {
    await api(`/api/tickets/${number.value}/reopen`, { method: 'POST' })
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
  if (showEmailToggle.value) loadNotify()
  if (showStaffPanel.value) {
    // Not on the link-session whitelist: scoped agents never see the staff panel.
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
const isResolved = computed(() => ticket.value?.status === 'resolved')
// Closing is not on the link-session whitelist (it would answer 403 SCOPE_RESTRICTED).
const canClose = computed(() => !agentMode.value && !scoped.value && !isClosed.value)
// Reopen and rating are on the whitelist; both are the requester's (user side only).
const canReopen = computed(() => !agentMode.value && isResolved.value)
const showRating = computed(() => !agentMode.value && (isResolved.value || isClosed.value))
// Filing a new ticket is not possible from a link session.
const canReference = computed(() => !agentMode.value && !scoped.value && isClosed.value)
const toContextEntries = useContextEntries()
// Staff see the related info in the requester panel.
const contextEntries = computed(() =>
  showStaffPanel.value ? [] : toContextEntries(ticket.value?.context),
)

/** Presence: "replying" while the reply box holds a draft (a closed ticket has no reply box). */
const drafting = ref(false)
const cannedValues = computed<CannedValues | undefined>(() =>
  ticket.value && showStaffPanel.value
    ? {
        'user.name': ticket.value.requester.username,
        'user.email': ticket.value.requester.email,
        'ticket.number': ticket.value.numberLabel,
        'ticket.subject': ticket.value.subject,
        'agent.name': auth.user?.username ?? '',
      }
    : undefined,
)
</script>

<template>
  <section>
    <RouterLink
      v-if="!scoped"
      :to="agentMode ? '/agent' : '/'"
      class="btn-quiet -ml-3 text-sm"
      :class="fabSafe ? 'mb-1' : ''"
      data-test="back"
    >
      <Icon name="back" />
      {{ $t('detail.back') }}
    </RouterLink>
    <p v-if="error" class="error-text my-3">{{ error }}</p>
    <p v-if="!ticket && !error" class="mt-4 text-gray-500">{{ $t('common.loading') }}</p>
    <div v-if="ticket" class="mt-3 grid gap-4" :class="showStaffPanel ? 'lg:grid-cols-[1fr_18rem]' : ''">
      <div class="min-w-0 space-y-4">
        <PresenceBanner
          v-if="showStaffPanel"
          :key="ticket.number"
          :ticket-number="ticket.number"
          :mode="drafting && !isClosed ? 'replying' : 'viewing'"
        />
        <header class="card p-5 sm:p-6">
          <div class="flex flex-wrap items-start gap-3">
            <h1 class="min-w-0 text-xl font-bold tracking-tight text-gray-900 dark:text-white">
              <span class="mr-1 font-medium text-gray-400 tabular-nums dark:text-dark-500">{{
                ticket.numberLabel
              }}</span>
              {{ ticket.subject }}
            </h1>
            <button
              v-if="canReopen"
              class="btn-secondary btn-sm ml-auto"
              :disabled="busy"
              data-test="reopen"
              @click="reopen"
            >
              {{ $t('detail.reopen') }}
            </button>
            <button
              v-if="canClose"
              class="btn-secondary btn-sm"
              :class="canReopen ? '' : 'ml-auto'"
              data-test="close-ticket"
              :disabled="busy"
              @click="closeTicket"
            >
              {{ $t('detail.closeTicket') }}
            </button>
          </div>
          <div
            class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-gray-500 dark:text-dark-400"
          >
            <StatusBadge :status="ticket.status" :requester="!agentMode" />
            <PriorityBadge :priority="ticket.priority" />
            <span>{{ categoryName(ticket.categoryId, categories) }}</span>
            <span v-if="agentMode">{{ ticket.requester.username }} · {{ ticket.requester.email }}</span>
            <span>{{ $t('detail.createdAt') }} {{ fmtTime(ticket.createdAt) }}</span>
          </div>
          <dl
            v-if="contextEntries.length"
            class="mt-4 grid gap-x-6 gap-y-1.5 border-t border-gray-100 pt-4 text-xs sm:grid-cols-2 dark:border-dark-700/60"
          >
            <div v-for="[k, v] in contextEntries" :key="k" class="flex gap-2">
              <dt class="text-gray-500">{{ k }}</dt>
              <dd class="break-all">{{ v }}</dd>
            </div>
          </dl>
        </header>
        <MessageTimeline :messages="messages" @expired="onExpired" />
        <RatingWidget
          v-if="showRating"
          :key="ticket.number"
          :ticket-number="ticket.number"
          :rating="ticket.rating"
          @stale="load"
        />
        <div
          v-if="isClosed"
          class="card flex flex-col items-center px-6 py-6 text-center text-sm text-gray-500 dark:text-dark-400"
        >
          <Icon name="lock" :size="20" class="mb-2 text-gray-400 dark:text-dark-500" />
          <p>{{ $t('detail.closedNotice') }}</p>
          <RouterLink
            v-if="canReference"
            :to="`/new?from=${ticket.number}`"
            class="btn-primary mt-3 inline-flex"
            data-test="new-referencing"
          >
            {{ $t('detail.newReferencing') }}
          </RouterLink>
        </div>
        <ReplyBox
          v-else
          ref="replyBox"
          :staff="agentMode && !scoped"
          :busy="busy"
          :canned-values="cannedValues"
          @submit="reply"
          @drafting="drafting = $event"
        />
        <label
          v-if="showEmailToggle && notifyReady"
          class="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300"
        >
          <input
            id="notify-replies"
            type="checkbox"
            :checked="notifyReplies"
            :disabled="notifyBusy"
            @change="setNotify(($event.target as HTMLInputElement).checked)"
          />
          {{ $t('detail.emailMe') }}
        </label>
      </div>
      <div v-if="showStaffPanel" class="space-y-4">
        <StaffPanel
          :ticket="ticket"
          :categories="categories"
          :assignees="assignees"
          @updated="load"
        />
        <RequesterPanel :ticket="ticket" />
      </div>
    </div>
  </section>
</template>
