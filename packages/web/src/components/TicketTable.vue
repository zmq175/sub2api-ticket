<script setup lang="ts">
import { categoryName } from '../categories'
import { fmtTime } from '../format'
import type { CategoryDto, TicketDto } from '../types'
import PriorityBadge from './PriorityBadge.vue'
import StatusBadge from './StatusBadge.vue'

defineProps<{ items: TicketDto[]; agent?: boolean; categories: CategoryDto[] }>()
</script>

<template>
  <div class="card overflow-x-auto">
    <table class="w-full text-left text-sm">
      <thead class="border-b border-gray-200 text-xs text-gray-500 dark:border-gray-700 dark:text-gray-400">
        <tr>
          <th class="px-4 py-2 font-medium">#</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.subject') }}</th>
          <th v-if="agent" class="px-4 py-2 font-medium">{{ $t('tickets.requester') }}</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.category') }}</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.priority') }}</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.status') }}</th>
          <th v-if="agent" class="px-4 py-2 font-medium">{{ $t('tickets.assignee') }}</th>
          <th class="px-4 py-2 font-medium">{{ $t('tickets.updated') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="tk in items"
          :key="tk.id"
          class="border-b border-gray-100 last:border-0 hover:bg-gray-50 dark:border-gray-700/50 dark:hover:bg-gray-700/40"
        >
          <td class="whitespace-nowrap px-4 py-2 text-gray-500">{{ tk.numberLabel }}</td>
          <td class="max-w-xs px-4 py-2">
            <RouterLink
              :to="agent ? `/agent/t/${tk.number}` : `/t/${tk.number}`"
              class="block truncate font-medium hover:text-primary"
            >
              {{ tk.subject }}
            </RouterLink>
          </td>
          <td v-if="agent" class="px-4 py-2 text-gray-600 dark:text-gray-300">
            {{ tk.requester.email }}
          </td>
          <td class="whitespace-nowrap px-4 py-2">{{ categoryName(tk.categoryId, categories) }}</td>
          <td class="px-4 py-2"><PriorityBadge :priority="tk.priority" /></td>
          <td class="px-4 py-2"><StatusBadge :status="tk.status" /></td>
          <td v-if="agent" class="px-4 py-2">
            {{ tk.assignee?.username ?? $t('common.unassigned') }}
          </td>
          <td class="whitespace-nowrap px-4 py-2 text-gray-500">{{ fmtTime(tk.lastActivityAt) }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
