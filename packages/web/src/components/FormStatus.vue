<script setup lang="ts">
defineProps<{ error: string; loadFailed?: boolean; saved?: boolean; savedText?: string }>()
defineEmits<{ retry: [] }>()
</script>

<template>
  <p v-if="error" class="error-text" data-test="form-error">
    {{ error }}
    <button
      v-if="loadFailed"
      type="button"
      class="btn-ghost ml-2"
      data-test="settings-retry"
      @click="$emit('retry')"
    >
      {{ $t('common.retry') }}
    </button>
  </p>
  <p
    v-if="saved"
    role="status"
    data-test="saved"
    class="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800 dark:bg-teal-950 dark:text-teal-300"
  >
    {{ savedText ?? $t('settings.saved') }}
  </p>
</template>
