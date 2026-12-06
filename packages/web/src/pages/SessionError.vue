<script setup lang="ts">
import { computed } from 'vue'
import { auth } from '../auth'

const key = computed(() =>
  auth.error === 'NO_TOKEN'
    ? 'noToken'
    : auth.error === 'EXCHANGE_FAILED'
      ? 'exchangeFailed'
      : 'expired',
)
</script>

<template>
  <section class="card mx-auto mt-16 max-w-md p-8 text-center">
    <h1 class="mb-2 text-lg font-semibold">{{ $t(`session.${key}Title`) }}</h1>
    <p class="text-sm text-gray-500 dark:text-gray-400">{{ $t(`session.${key}Hint`) }}</p>
    <p v-if="auth.code" class="mt-3 text-xs text-gray-400">{{ auth.code }}</p>
  </section>
</template>
