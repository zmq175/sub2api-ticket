<script setup lang="ts">
import type { TicketStatus } from '@sub2api-ticket/shared'
import { computed } from 'vue'

const props = defineProps<{ status: TicketStatus }>()

const color = computed(
  () =>
    ({
      open: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300',
      in_progress: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
      waiting_user: 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300',
      resolved: 'bg-teal-100 text-teal-800 dark:bg-teal-950 dark:text-teal-300',
      closed: 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
    })[props.status],
)
</script>

<template>
  <span class="inline-block rounded-full px-2 py-0.5 text-xs font-medium" :class="color">
    {{ $t(`status.${status}`) }}
  </span>
</template>
