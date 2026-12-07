<script setup lang="ts">
/** A write-only secret: blank keeps the stored value, "Clear" marks it for removal. */
defineProps<{ id: string; label: string; isSet: boolean }>()
const value = defineModel<string>({ required: true })
const clear = defineModel<boolean>('clear', { required: true })
</script>

<template>
  <div>
    <label class="label" :for="id">{{ label }}</label>
    <div class="flex gap-2">
      <input
        :id="id"
        v-model="value"
        type="password"
        class="input"
        autocomplete="new-password"
        :placeholder="isSet ? $t('settings.secretSet') : $t('settings.secretUnset')"
        @input="clear = false"
      />
      <button
        type="button"
        class="btn-ghost"
        :data-test="`${id}-clear`"
        :disabled="!isSet && !value"
        @click="(clear = true), (value = '')"
      >
        {{ $t('settings.clear') }}
      </button>
    </div>
    <span v-if="clear" class="mt-1 block text-xs text-amber-700" :data-test="`${id}-will-clear`">
      {{ $t('settings.willClear') }}
    </span>
  </div>
</template>
