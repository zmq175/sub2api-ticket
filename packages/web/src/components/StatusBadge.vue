<script setup lang="ts">
import type { TicketStatus } from '@sub2api-ticket/shared'
import { computed } from 'vue'

// `requester`: shown to the person who filed the ticket, where "waiting on user" means "your turn".
const props = defineProps<{ status: TicketStatus; requester?: boolean }>()
const color = computed(
  () =>
    ({
      open: 'bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-300',
      in_progress: 'bg-primary-soft text-primary-ink dark:bg-primary/15 dark:text-primary-ink-dark',
      waiting_user: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
      resolved: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
      closed: 'bg-gray-100 text-gray-600 dark:bg-dark-700 dark:text-dark-300',
    })[props.status],
)
const label = computed(() =>
  props.requester && props.status === 'waiting_user'
    ? 'tickets.needsReply'
    : `status.${props.status}`,
)
</script>

<template>
  <span class="badge" :class="color">{{ $t(label) }}</span>
</template>
