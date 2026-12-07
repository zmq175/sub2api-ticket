<script setup lang="ts">
import type { Priority } from '@sub2api-ticket/shared'
import { computed } from 'vue'

const props = defineProps<{ priority: Priority }>()

const color = computed(
  () =>
    ({
      low: 'text-gray-500 dark:text-dark-400',
      normal: 'text-gray-700 dark:text-gray-300',
      high: 'text-orange-600 dark:text-orange-400',
      urgent: 'text-red-600 dark:text-red-400',
    })[props.priority],
)
</script>

<template>
  <span class="text-xs font-medium" :class="color">{{ $t(`priority.${priority}`) }}</span>
</template>
