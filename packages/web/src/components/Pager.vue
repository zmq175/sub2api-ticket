<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ pageSize: number; total: number }>()
const page = defineModel<number>('page', { required: true })
const pages = computed(() => Math.max(1, Math.ceil(props.total / props.pageSize)))
</script>

<template>
  <div class="flex items-center justify-between pt-4 text-sm text-gray-500 dark:text-dark-400">
    <span>{{ $t('common.total', { n: total }) }}</span>
    <div class="flex items-center gap-2">
      <button class="btn-secondary btn-sm" :disabled="page <= 1" @click="page--">{{ $t('common.prev') }}</button>
      <span class="tabular-nums">{{ page }} / {{ pages }}</span>
      <button class="btn-secondary btn-sm" :disabled="page >= pages" @click="page++">
        {{ $t('common.next') }}
      </button>
    </div>
  </div>
</template>
