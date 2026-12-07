<script setup lang="ts">
import { computed } from 'vue'
import { categoryName } from '../categories'
import { fmtTime } from '../format'
import type { CategoryDto, TicketDto } from '../types'
import Icon from './Icon.vue'
import PriorityBadge from './PriorityBadge.vue'
import SlaBadge from './SlaBadge.vue'
import StatusBadge from './StatusBadge.vue'

const props = defineProps<{
  items: TicketDto[]
  agent?: boolean
  categories: CategoryDto[]
  /** Show checkboxes; at most `max` tickets can be selected at once. */
  selectable?: boolean
  max?: number
}>()
const selected = defineModel<number[]>('selected', { default: () => [] })

const limit = computed(() => props.max ?? Number.POSITIVE_INFINITY)
const isSelected = (n: number) => selected.value.includes(n)
const full = computed(() => selected.value.length >= limit.value)
/** Checked when nothing more on this page can be added (everything, or the limit). */
const pageChecked = computed(
  () =>
    selected.value.length > 0 && (full.value || props.items.every((tk) => isSelected(tk.number))),
)

function toggle(n: number, on: boolean) {
  if (on && !isSelected(n) && !full.value) selected.value = [...selected.value, n]
  else if (!on) selected.value = selected.value.filter((x) => x !== n)
}

function togglePage(on: boolean) {
  const page = props.items.map((tk) => tk.number)
  if (!on) {
    selected.value = selected.value.filter((n) => !page.includes(n))
    return
  }
  const next = [...selected.value]
  for (const n of page) if (!next.includes(n) && next.length < limit.value) next.push(n)
  selected.value = next
}

const checked = (e: Event) => (e.target as HTMLInputElement).checked
</script>

<template>
  <!-- Requesters: a two-line list that reads the same in a phone-width frame. -->
  <ul v-if="!agent" class="card divide-y divide-gray-100 overflow-hidden dark:divide-dark-700/60">
    <li v-for="tk in items" :key="tk.id">
      <RouterLink
        :to="`/t/${tk.number}`"
        class="group flex items-center gap-4 px-4 py-3.5 transition-colors hover:bg-gray-50 sm:px-5 dark:hover:bg-dark-800/40"
        :class="tk.status === 'waiting_user' ? 'bg-amber-50/60 dark:bg-amber-950/20' : ''"
        data-test="ticket-row"
      >
        <div class="min-w-0 flex-1">
          <p
            class="truncate font-medium text-gray-900 group-hover:text-primary-ink dark:text-gray-100 dark:group-hover:text-primary-ink-dark"
          >
            {{ tk.subject }}
          </p>
          <p class="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-gray-500 dark:text-dark-400">
            <span class="tabular-nums">{{ tk.numberLabel }}</span>
            <span aria-hidden="true">·</span>
            <span>{{ categoryName(tk.categoryId, categories) }}</span>
            <span aria-hidden="true">·</span>
            <span>{{ $t('tickets.updatedAt', { time: fmtTime(tk.lastActivityAt) }) }}</span>
          </p>
        </div>
        <StatusBadge :status="tk.status" requester />
        <Icon
          name="chevronRight"
          class="hidden text-gray-300 transition-transform group-hover:translate-x-0.5 sm:block dark:text-dark-600"
        />
      </RouterLink>
    </li>
  </ul>
  <div v-else class="card overflow-x-auto">
    <table class="data-table">
      <thead>
        <tr>
          <th v-if="selectable" class="w-8 !pr-0">
            <input
              type="checkbox"
              :checked="pageChecked"
              :aria-label="$t('agent.selectPage')"
              data-test="select-page"
              @change="togglePage(checked($event))"
            />
          </th>
          <th>#</th>
          <th>{{ $t('tickets.subject') }}</th>
          <th>{{ $t('tickets.requester') }}</th>
          <th>{{ $t('tickets.category') }}</th>
          <th>{{ $t('tickets.priority') }}</th>
          <th>{{ $t('tickets.status') }}</th>
          <th>{{ $t('tickets.sla') }}</th>
          <th>{{ $t('tickets.assignee') }}</th>
          <th>{{ $t('tickets.updated') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="tk in items"
          :key="tk.id"
          :class="selectable && isSelected(tk.number) ? '!bg-primary/5' : ''"
        >
          <td v-if="selectable" class="!pr-0">
            <input
              type="checkbox"
              :checked="isSelected(tk.number)"
              :disabled="!isSelected(tk.number) && full"
              :aria-label="$t('agent.selectRow', { n: tk.numberLabel })"
              data-test="select-row"
              @change="toggle(tk.number, checked($event))"
            />
          </td>
          <td class="whitespace-nowrap text-gray-500 tabular-nums dark:text-dark-400">
            {{ tk.numberLabel }}
          </td>
          <td class="max-w-xs">
            <RouterLink
              :to="`/agent/t/${tk.number}`"
              class="block truncate font-medium text-gray-900 hover:text-primary-ink dark:text-gray-100 dark:hover:text-primary-ink-dark"
            >
              {{ tk.subject }}
            </RouterLink>
            <span v-if="tk.tags?.length" class="mt-1 flex flex-wrap gap-1">
              <span
                v-for="tag in tk.tags"
                :key="tag"
                class="badge bg-gray-100 px-2 text-gray-600 dark:bg-dark-700 dark:text-dark-300"
                data-test="row-tag"
                >{{ tag }}</span
              >
            </span>
          </td>
          <td class="text-gray-600 dark:text-dark-300">{{ tk.requester.email }}</td>
          <td class="whitespace-nowrap">{{ categoryName(tk.categoryId, categories) }}</td>
          <td><PriorityBadge :priority="tk.priority" /></td>
          <td><StatusBadge :status="tk.status" /></td>
          <td>
            <SlaBadge v-if="tk.sla" :sla="tk.sla" />
            <span v-else class="text-gray-400 dark:text-dark-500">—</span>
          </td>
          <td class="whitespace-nowrap">
            {{ tk.assignee?.username ?? $t('common.unassigned') }}
          </td>
          <td class="whitespace-nowrap text-gray-500 dark:text-dark-400">
            {{ fmtTime(tk.lastActivityAt) }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
