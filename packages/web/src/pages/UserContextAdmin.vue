<script setup lang="ts">
import type { UserContextSettings, UserContextSettingsDto } from '@sub2api-ticket/shared'
import { computed, reactive } from 'vue'
import FormStatus from '../components/FormStatus.vue'
import SecretInput from '../components/SecretInput.vue'
import { secretValue, useSettingsForm } from '../settings-form'

const form = reactive({
  enabled: false,
  /** As stored: turning the feature on (or giving it a new key) needs the acknowledgement. */
  wasEnabled: false,
  apiKey: '',
  apiKeySet: false,
  clearKey: false,
  ack: false,
})

function fill(d: UserContextSettingsDto) {
  form.enabled = d.enabled
  form.wasEnabled = d.enabled
  form.apiKeySet = d.apiKeySet
  form.apiKey = ''
  form.clearKey = false
  form.ack = false
}

function body(): UserContextSettings {
  const apiKey = secretValue(form.apiKey, form.clearKey)
  return { enabled: form.enabled, ...(apiKey === undefined ? {} : { apiKey }) }
}

const { error, loadFailed, loaded, saved, busy, load, save, edited } = useSettingsForm<
  UserContextSettingsDto,
  UserContextSettings
>({ url: '/api/admin/settings/user-context', fill, body })

const needsAck = computed(() => form.enabled && (!form.wasEnabled || !!form.apiKey.trim()))
const keyMissing = computed(
  () => form.enabled && (form.clearKey || (!form.apiKeySet && !form.apiKey.trim())),
)
const blocked = computed(() => (needsAck.value && !form.ack) || keyMissing.value)
</script>

<template>
  <section class="mx-auto max-w-2xl space-y-4">
    <h1 class="text-xl font-semibold">{{ $t('userContext.title') }}</h1>
    <p class="text-sm text-gray-600 dark:text-gray-300">{{ $t('userContext.hint') }}</p>
    <div
      role="alert"
      data-test="uc-warning"
      class="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm font-medium text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200"
    >
      {{ $t('userContext.warning') }}
    </div>
    <FormStatus :error="error" :load-failed="loadFailed" :saved="saved" @retry="load" />
    <form
      id="uc-form"
      class="card space-y-4 p-4"
      @submit.prevent="blocked || save()"
      @input="edited"
      @change="edited"
    >
      <label class="flex items-center gap-2 text-sm">
        <input id="uc-enabled" v-model="form.enabled" type="checkbox" />
        {{ $t('userContext.enabled') }}
      </label>
      <SecretInput
        id="uc-key"
        v-model="form.apiKey"
        v-model:clear="form.clearKey"
        :label="$t('userContext.apiKey')"
        :is-set="form.apiKeySet"
      />
      <label v-if="needsAck" class="flex items-start gap-2 text-sm font-medium">
        <input id="uc-ack" v-model="form.ack" type="checkbox" class="mt-1" />
        {{ $t('userContext.ack') }}
      </label>
      <p v-if="keyMissing" class="text-xs text-amber-700" data-test="uc-key-missing">
        {{ $t('userContext.keyRequired') }}
      </p>
      <p v-else-if="needsAck && !form.ack" class="text-xs text-amber-700" data-test="uc-ack-required">
        {{ $t('userContext.ackRequired') }}
      </p>
      <button class="btn-primary" data-test="save-uc" :disabled="busy || !loaded || blocked">
        {{ $t('common.save') }}
      </button>
    </form>
  </section>
</template>
