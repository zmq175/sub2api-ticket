<script setup lang="ts">
import { PRIORITIES, TICKET_STATUSES } from '@sub2api-ticket/shared'
import { ref } from 'vue'
import { api } from '../api'
import { useErrorText } from '../format'
import type { AssigneeDto, CategoryDto, TicketDto } from '../types'
import { ui } from '../ui'

const props = defineProps<{
  ticket: TicketDto
  categories: CategoryDto[]
  assignees: AssigneeDto[]
}>()
const emit = defineEmits<{ updated: [] }>()

const errorText = useErrorText()
const error = ref('')
const busy = ref(false)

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
</script>

<template>
  <aside class="card space-y-4 p-4">
    <h2 class="text-sm font-semibold">{{ $t('staff.title') }}</h2>
    <p v-if="error" class="error-text">{{ error }}</p>
    <label class="block">
      <span class="label">{{ $t('staff.status') }}</span>
      <select
        class="input"
        :value="ticket.status"
        :disabled="busy"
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
        :disabled="busy"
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
        :disabled="busy"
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
        :disabled="busy"
        @change="patch({ assigneeId: val($event) || null })"
      >
        <option value="">{{ $t('common.unassigned') }}</option>
        <option v-for="a in assignees" :key="a.id" :value="a.id">{{ a.username }}</option>
      </select>
    </label>
  </aside>
</template>
