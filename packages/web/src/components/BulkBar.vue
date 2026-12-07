<script setup lang="ts">
import {
  type BulkBody,
  type BulkResult,
  MAX_BULK,
  TICKET_STATUSES,
  type TicketStatus,
} from '@sub2api-ticket/shared'
import { computed, ref } from 'vue'
import { ApiError, api } from '../api'
import { useErrorText } from '../format'
import type { AssigneeDto } from '../types'

const props = defineProps<{ numbers: number[]; assignees: AssigneeDto[] }>()
const emit = defineEmits<{
  /** The action ran: `failed` are the tickets it could not change. */
  done: [{ ok: number; failed: number[] }]
  clear: []
}>()

type Kind = 'assign' | 'status' | 'addTag' | 'removeTag'
const KINDS: Kind[] = ['assign', 'status', 'addTag', 'removeTag']

const errorText = useErrorText()
const kind = ref<Kind>('assign')
const assigneeId = ref('')
const status = ref<TicketStatus>('resolved')
const tag = ref('')
const busy = ref(false)
const error = ref('')
const failures = ref<{ number: number; reason: string }[]>([])

const ready = computed(
  () =>
    !busy.value && ((kind.value !== 'addTag' && kind.value !== 'removeTag') || !!tag.value.trim()),
)

function action(): BulkBody['action'] {
  switch (kind.value) {
    case 'assign':
      return { assigneeId: assigneeId.value || null }
    case 'status':
      return { status: status.value }
    case 'addTag':
      return { addTags: [tag.value.trim()] }
    case 'removeTag':
      return { removeTags: [tag.value.trim()] }
  }
}

async function apply() {
  if (!ready.value) return
  busy.value = true
  error.value = ''
  failures.value = []
  try {
    const body: BulkBody = { numbers: props.numbers.slice(0, MAX_BULK), action: action() }
    const r = await api<BulkResult>('/api/agent/tickets/bulk', {
      method: 'POST',
      body: JSON.stringify(body),
    })
    const failed = r.results.flatMap((x) => (x.ok ? [] : [x]))
    failures.value = failed.map((x) => ({
      number: x.number,
      reason: errorText(new ApiError(0, x.code, x.code)),
    }))
    emit('done', { ok: r.results.length - failed.length, failed: failed.map((x) => x.number) })
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div
    class="card mb-3 space-y-2 border-primary/40 p-3 text-sm"
    role="region"
    :aria-label="$t('bulk.title')"
    data-test="bulk-bar"
  >
    <div class="flex flex-wrap items-center gap-2">
      <span class="font-medium">{{ $t('bulk.selected', { n: numbers.length }) }}</span>
      <span v-if="numbers.length >= MAX_BULK" class="text-xs text-amber-700 dark:text-amber-300" data-test="bulk-limit">
        {{ $t('bulk.limit', { n: MAX_BULK }) }}
      </span>
      <select v-model="kind" class="input w-auto" :aria-label="$t('bulk.action')" data-test="bulk-kind">
        <option v-for="k in KINDS" :key="k" :value="k">{{ $t(`bulk.kind.${k}`) }}</option>
      </select>
      <select
        v-if="kind === 'assign'"
        v-model="assigneeId"
        class="input w-auto"
        :aria-label="$t('staff.assignee')"
        data-test="bulk-assignee"
      >
        <option value="">{{ $t('common.unassigned') }}</option>
        <option v-for="a in assignees" :key="a.id" :value="a.id">{{ a.username }}</option>
      </select>
      <select
        v-else-if="kind === 'status'"
        v-model="status"
        class="input w-auto"
        :aria-label="$t('staff.status')"
        data-test="bulk-status"
      >
        <option v-for="s in TICKET_STATUSES" :key="s" :value="s">{{ $t(`status.${s}`) }}</option>
      </select>
      <input
        v-else
        v-model="tag"
        class="input w-40"
        maxlength="64"
        :aria-label="$t('tags.label')"
        :placeholder="$t('tags.label')"
        data-test="bulk-tag"
        @keydown.enter.prevent="apply"
      />
      <button type="button" class="btn-primary" :disabled="!ready" data-test="bulk-apply" @click="apply">
        {{ busy ? $t('bulk.applying') : $t('bulk.apply') }}
      </button>
      <button type="button" class="btn-ghost ml-auto" @click="emit('clear')">{{ $t('bulk.clear') }}</button>
    </div>
    <p v-if="error" class="error-text">{{ error }}</p>
    <div v-if="failures.length" role="alert">
      <p class="text-red-700 dark:text-red-300">{{ $t('bulk.failed', { n: failures.length }) }}</p>
      <ul class="mt-1 list-inside list-disc text-xs">
        <li v-for="f in failures" :key="f.number" data-test="bulk-failure">
          {{ $t('bulk.failure', { n: `#${f.number}`, reason: f.reason }) }}
        </li>
      </ul>
    </div>
  </div>
</template>
