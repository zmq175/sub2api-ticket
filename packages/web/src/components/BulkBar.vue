<script setup lang="ts">
import {
  type BulkBody,
  type BulkResult,
  MAX_BULK,
  MAX_TAG_LENGTH,
  TICKET_STATUSES,
  type TicketStatus,
} from '@sub2api-ticket/shared'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ApiError, api } from '../api'
import { useErrorText } from '../format'
import { validTagName } from '../tag-name'
import type { AssigneeDto } from '../types'

const props = defineProps<{ numbers: number[]; assignees: AssigneeDto[] }>()
const emit = defineEmits<{
  /** The action ran: `failed` are the tickets it could not change. */
  done: [{ ok: number; failed: number[] }]
  clear: []
}>()

type Kind = 'assign' | 'status' | 'addTag' | 'removeTag'
const KINDS: Kind[] = ['assign', 'status', 'addTag', 'removeTag']
/** Explicit choice for "unassign": an untouched select must never unassign everything. */
const UNASSIGN = '__unassign__'

const { t } = useI18n()
const errorText = useErrorText()
/** '' until the agent picks an action, so Apply cannot run by accident. */
const kind = ref<Kind | ''>('')
/** '' until a person (or UNASSIGN) is picked. */
const assigneeId = ref('')
const status = ref<TicketStatus>('resolved')
const tag = ref('')
const busy = ref(false)
const error = ref('')
const failures = ref<{ number: number; reason: string }[]>([])

const ready = computed(() => {
  if (busy.value) return false
  switch (kind.value) {
    case '':
      return false
    case 'assign':
      return assigneeId.value !== ''
    case 'status':
      return true
    default:
      return !!tag.value.trim()
  }
})

/** The action to send, or null (with `error` set) when the tag name is invalid. */
function action(): BulkBody['action'] | null {
  switch (kind.value) {
    case 'assign':
      return { assigneeId: assigneeId.value === UNASSIGN ? null : assigneeId.value }
    case 'status':
      return { status: status.value }
    case 'addTag':
    case 'removeTag': {
      const name = validTagName(tag.value)
      if (!name) {
        error.value = t('errors.TAG_INVALID')
        return null
      }
      return kind.value === 'addTag' ? { addTags: [name] } : { removeTags: [name] }
    }
    default:
      return null
  }
}

async function apply() {
  if (!ready.value) return
  error.value = ''
  failures.value = []
  const act = action()
  if (!act) return
  busy.value = true
  try {
    const body: BulkBody = { numbers: props.numbers.slice(0, MAX_BULK), action: act }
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
        <option value="" disabled>{{ $t('bulk.chooseAction') }}</option>
        <option v-for="k in KINDS" :key="k" :value="k">{{ $t(`bulk.kind.${k}`) }}</option>
      </select>
      <select
        v-if="kind === 'assign'"
        v-model="assigneeId"
        class="input w-auto"
        :aria-label="$t('staff.assignee')"
        data-test="bulk-assignee"
      >
        <option value="" disabled>{{ $t('bulk.chooseAssignee') }}</option>
        <option :value="UNASSIGN">{{ $t('bulk.unassign') }}</option>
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
        v-else-if="kind"
        v-model="tag"
        class="input w-40"
        :maxlength="MAX_TAG_LENGTH"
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
