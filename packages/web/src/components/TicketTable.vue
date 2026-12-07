<script setup lang="ts">
import { computed } from 'vue'
import { categoryName } from '../categories'
import { fmtTime } from '../format'
import type { CategoryDto, TicketDto } from '../types'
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
  <div class="card overflow-x-auto">
    <table class="w-full text-left text-sm">
      <thead class="border-b border-gray-200 text-xs text-gray-500 dark:border-gray-700 dark:text-gray-400">
        <tr>
          <th v-if="selectable" class="w-8 py-2 pl-4">
            <input
              type="checkbox"
              :checked="pageChecked"
              :aria-label="$t('agent.selectPage')"
              data-test="select-page"
              @change="togglePage(checked($event))"
            />
          </th>
          <th class="px-4 py-2 font-medium">#</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.subject') }}</th>
          <th v-if="agent" class="px-4 py-2 font-medium">{{ $t('tickets.requester') }}</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.category') }}</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.priority') }}</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.status') }}</th>
          <th v-if="agent" class="px-4 py-2 font-medium">{{ $t('tickets.sla') }}</th>
          <th v-if="agent" class="px-4 py-2 font-medium">{{ $t('tickets.assignee') }}</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.updated') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="tk in items"
          :key="tk.id"
          class="border-b border-gray-100 last:border-0 hover:bg-gray-50 dark:border-gray-700/50 dark:hover:bg-gray-700/40"
          :class="selectable && isSelected(tk.number) ? 'bg-primary/5' : ''"
        >
          <td v-if="selectable" class="py-2 pl-4">
            <input
              type="checkbox"
              :checked="isSelected(tk.number)"
              :disabled="!isSelected(tk.number) && full"
              :aria-label="$t('agent.selectRow', { n: tk.numberLabel })"
              data-test="select-row"
              @change="toggle(tk.number, checked($event))"
            />
          </td>
          <td class="whitespace-nowrap px-4 py-2 text-gray-500">{{ tk.numberLabel }}</td>
          <td class="max-w-xs px-4 py-2">
            <RouterLink
              :to="agent ? `/agent/t/${tk.number}` : `/t/${tk.number}`"
              class="block truncate font-medium hover:text-primary"
            >
              {{ tk.subject }}
            </RouterLink>
            <span v-if="agent && tk.tags?.length" class="mt-0.5 flex flex-wrap gap-1">
              <span
                v-for="tag in tk.tags"
                :key="tag"
                class="rounded-full bg-gray-100 px-1.5 text-xs text-gray-600 dark:bg-gray-700 dark:text-gray-300"
                data-test="row-tag"
                >{{ tag }}</span
              >
            </span>
          </td>
          <td v-if="agent" class="px-4 py-2 text-gray-600 dark:text-gray-300">
            {{ tk.requester.email }}
          </td>
          <td class="whitespace-nowrap px-4 py-2">{{ categoryName(tk.categoryId, categories) }}</td>
          <td class="px-4 py-2"><PriorityBadge :priority="tk.priority" /></td>
          <td class="px-4 py-2"><StatusBadge :status="tk.status" /></td>
          <td v-if="agent" class="px-4 py-2">
            <SlaBadge v-if="tk.sla" :sla="tk.sla" />
            <span v-else class="text-gray-400">—</span>
          </td>
          <td v-if="agent" class="px-4 py-2">
            {{ tk.assignee?.username ?? $t('common.unassigned') }}
          </td>
          <td class="whitespace-nowrap px-4 py-2 text-gray-500">{{ fmtTime(tk.lastActivityAt) }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
