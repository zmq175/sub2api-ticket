<script setup lang="ts">
import { PRIORITIES, TICKET_STATUSES } from '@sub2api-ticket/shared'
import { computed, ref, watch } from 'vue'
import { api } from '../api'
import { useErrorText } from '../format'
import type { AssigneeDto, CategoryDto, TicketDto } from '../types'
import { ui } from '../ui'
import SlaBadge from './SlaBadge.vue'
import TagEditor from './TagEditor.vue'

const props = defineProps<{
  ticket: TicketDto
  categories: CategoryDto[]
  assignees: AssigneeDto[]
}>()
const emit = defineEmits<{ updated: [] }>()

const errorText = useErrorText()
const error = ref('')
const busy = ref(false)
// Closed is terminal (server answers 409 TICKET_CLOSED), so nothing here is editable.
const closed = computed(() => props.ticket.status === 'closed')
const locked = computed(() => busy.value || closed.value)

async function patch(body: Record<string, unknown>) {
  busy.value = true
  error.value = ''
  try {
    await api(`/api/agent/tickets/${props.ticket.number}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    })
    emit('updated')
  } catch (e) {
    error.value = errorText(e)
    emit('updated') // reload so the selects fall back to the server state
  } finally {
    busy.value = false
  }
}

const val = (e: Event) => (e.target as HTMLSelectElement).value

// Tag edits answer with the new list; a reload of the ticket replaces it.
const tagList = ref<string[]>([...(props.ticket.tags ?? [])])
watch(
  () => props.ticket.tags,
  (v) => {
    tagList.value = [...(v ?? [])]
  },
)
</script>

<template>
  <aside class="card space-y-4 p-4">
    <h2 class="text-sm font-semibold">{{ $t('staff.title') }}</h2>
    <p v-if="closed" class="text-sm text-gray-500 dark:text-gray-400" data-test="closed-note">{{ $t('staff.closedNote') }}</p>
    <p v-if="error" class="error-text">{{ error }}</p>
    <div v-if="ticket.sla">
      <span class="label">{{ $t('tickets.sla') }}</span>
      <SlaBadge :sla="ticket.sla" :first-response-at="ticket.firstResponseAt" countdown />
    </div>
    <label class="block">
      <span class="label">{{ $t('staff.status') }}</span>
      <select
        class="input"
        :value="ticket.status"
        :disabled="locked"
        @change="patch({ status: val($event) })"
      >
        <option v-for="s in TICKET_STATUSES" :key="s" :value="s">{{ $t(`status.${s}`) }}</option>
      </select>
    </label>
    <label class="block">
      <span class="label">{{ $t('staff.priority') }}</span>
      <select
        class="input"
        :value="ticket.priority"
        :disabled="locked"
        @change="patch({ priority: val($event) })"
      >
        <option v-for="p in PRIORITIES" :key="p" :value="p">{{ $t(`priority.${p}`) }}</option>
      </select>
    </label>
    <label class="block">
      <span class="label">{{ $t('staff.category') }}</span>
      <select
        class="input"
        :value="ticket.categoryId"
        :disabled="locked"
        @change="patch({ categoryId: val($event) })"
      >
        <option v-for="c in categories" :key="c.id" :value="c.id">
          {{ ui.locale === 'zh-CN' ? c.nameZh : c.nameEn }}
        </option>
      </select>
    </label>
    <label class="block">
      <span class="label">{{ $t('staff.assignee') }}</span>
      <select
        class="input"
        :value="ticket.assignee?.id ?? ''"
        :disabled="locked"
        @change="patch({ assigneeId: val($event) || null })"
      >
        <option value="">{{ $t('common.unassigned') }}</option>
        <option v-for="a in assignees" :key="a.id" :value="a.id">{{ a.username }}</option>
      </select>
    </label>
    <TagEditor
      v-if="ticket.tags"
      v-model="tagList"
      :ticket-number="ticket.number"
      :readonly="closed"
    />
  </aside>
</template>
