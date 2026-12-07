<script setup lang="ts">
import { LimitsSettings, type LimitsSettingsDto } from '@sub2api-ticket/shared'
import { computed, reactive } from 'vue'
import { useI18n } from 'vue-i18n'
import FormStatus from '../components/FormStatus.vue'
import SecretInput from '../components/SecretInput.vue'
import { secretValue, useSettingsForm } from '../settings-form'

const { t } = useI18n()

/** Per-user limits with the bounds of the LimitsSettings schema. */
const FIELDS = [
  { key: 'ticketsPerHour', id: 'lim-tickets', min: 1, max: 100 },
  { key: 'maxOpenTickets', id: 'lim-open', min: 1, max: 100 },
  { key: 'repliesPerHour', id: 'lim-replies', min: 1, max: 1000 },
  { key: 'uploadsPerDay', id: 'lim-uploads', min: 1, max: 1000 },
] as const
type LimitKey = (typeof FIELDS)[number]['key']

const form = reactive({
  ticketsPerHour: 5 as number,
  maxOpenTickets: 10 as number,
  repliesPerHour: 60 as number,
  uploadsPerDay: 50 as number,
  enabled: false,
  siteKey: '',
  secret: '',
  secretSet: false,
  clearSecret: false,
})

function fill(d: LimitsSettingsDto) {
  for (const f of FIELDS) form[f.key] = d[f.key]
  form.enabled = d.turnstile.enabled
  form.siteKey = d.turnstile.siteKey
  form.secretSet = d.turnstile.secretKeySet
  form.secret = ''
  form.clearSecret = false
}

function body(): LimitsSettings {
  const secretKey = secretValue(form.secret, form.clearSecret)
  return {
    ticketsPerHour: Number(form.ticketsPerHour),
    maxOpenTickets: Number(form.maxOpenTickets),
    repliesPerHour: Number(form.repliesPerHour),
    uploadsPerDay: Number(form.uploadsPerDay),
    turnstile: {
      enabled: form.enabled,
      siteKey: form.siteKey.trim(),
      ...(secretKey === undefined ? {} : { secretKey }),
    },
  }
}

function validate(b: LimitsSettings): string {
  for (const f of FIELDS) {
    const v = b[f.key as LimitKey]
    if (!Number.isInteger(v) || v < f.min || v > f.max)
      return t('settings.errRange', { field: t(`limits.${f.key}`), min: f.min, max: f.max })
  }
  return LimitsSettings.safeParse(b).success ? '' : t('errors.VALIDATION_FAILED')
}

const { error, loadFailed, loaded, saved, busy, load, save, edited } = useSettingsForm<
  LimitsSettingsDto,
  LimitsSettings
>({ url: '/api/admin/settings/limits', fill, body, validate })

/** Turnstile on needs a site key and a secret (stored, or typed now and not being cleared). */
const turnstileIncomplete = computed(
  () =>
    form.enabled &&
    (!form.siteKey.trim() || form.clearSecret || (!form.secretSet && !form.secret.trim())),
)
</script>

<template>
  <section class="max-w-2xl space-y-4">
    <h1 class="page-title">{{ $t('limits.title') }}</h1>
    <FormStatus :error="error" :load-failed="loadFailed" :saved="saved" @retry="load" />
    <form
      id="limits-form"
      class="card space-y-4 p-4"
      @submit.prevent="turnstileIncomplete || save()"
      @input="edited"
      @change="edited"
    >
      <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ $t('limits.perUser') }}</h2>
      <div class="grid gap-3 sm:grid-cols-2">
        <label v-for="f in FIELDS" :key="f.key" class="block">
          <span class="label">{{ $t(`limits.${f.key}`) }}</span>
          <input
            :id="f.id"
            v-model.number="form[f.key]"
            type="number"
            step="1"
            :min="f.min"
            :max="f.max"
            class="input"
          />
          <span class="mt-1 block text-xs text-gray-500">{{ f.min }}–{{ f.max }}</span>
        </label>
      </div>

      <fieldset class="space-y-3 border-t border-gray-100 pt-3 dark:border-dark-700">
        <legend class="text-sm font-semibold">{{ $t('limits.turnstile') }}</legend>
        <p class="text-xs text-gray-500">{{ $t('limits.turnstileHint') }}</p>
        <label class="flex items-center gap-2 text-sm">
          <input id="ts-enabled" v-model="form.enabled" type="checkbox" />
          {{ $t('limits.turnstileEnabled') }}
        </label>
        <label class="block">
          <span class="label">{{ $t('limits.siteKey') }}</span>
          <input id="ts-site-key" v-model="form.siteKey" class="input" autocomplete="off" />
        </label>
        <SecretInput
          id="ts-secret"
          v-model="form.secret"
          v-model:clear="form.clearSecret"
          :label="$t('limits.secretKey')"
          :is-set="form.secretSet"
        />
        <p v-if="turnstileIncomplete" class="text-xs text-amber-700" data-test="ts-incomplete">
          {{ $t('limits.incomplete') }}
        </p>
      </fieldset>

      <button
        class="btn-primary"
        data-test="save-limits"
        :disabled="busy || !loaded || turnstileIncomplete"
      >
        {{ $t('common.save') }}
      </button>
    </form>
  </section>
</template>
