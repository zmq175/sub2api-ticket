<script setup lang="ts">
import { DEFAULT_RETENTION_SETTINGS, RetentionSettings } from '@sub2api-ticket/shared'
import { reactive } from 'vue'
import { useI18n } from 'vue-i18n'
import FormStatus from '../components/FormStatus.vue'
import { useSettingsForm } from '../settings-form'

const { t } = useI18n()

/** Days typed when attachment deletion is first turned on. */
const ATTACHMENT_DAYS_ON = 365
const MAX_DAYS = 3650

/** Day fields where 0 means "keep forever"; `min` follows the RetentionSettings schema. */
const FIELDS = [
  { key: 'outboxDays', id: 'ret-outbox', min: 7 },
  { key: 'auditDays', id: 'ret-audit', min: 30 },
] as const
const ATTACHMENT_MIN = 30

const form = reactive({
  outboxDays: DEFAULT_RETENTION_SETTINGS.outboxDays as number,
  auditDays: DEFAULT_RETENTION_SETTINGS.auditDays as number,
  attachmentsOn: false,
  attachmentDays: ATTACHMENT_DAYS_ON as number,
})
/** The stored attachment setting: saving only asks again when deletion gets stricter. */
let storedAttachmentDays = 0

function fill(d: RetentionSettings) {
  form.outboxDays = d.outboxDays
  form.auditDays = d.auditDays
  form.attachmentsOn = d.closedAttachmentDays > 0
  form.attachmentDays = d.closedAttachmentDays > 0 ? d.closedAttachmentDays : ATTACHMENT_DAYS_ON
  storedAttachmentDays = d.closedAttachmentDays
}

const body = (): RetentionSettings => ({
  outboxDays: Number(form.outboxDays),
  auditDays: Number(form.auditDays),
  closedAttachmentDays: form.attachmentsOn ? Number(form.attachmentDays) : 0,
})

const daysOk = (v: number, min: number) =>
  Number.isInteger(v) && (v === 0 || (v >= min && v <= MAX_DAYS))

function validate(b: RetentionSettings): string {
  for (const f of FIELDS) {
    if (!daysOk(b[f.key], f.min))
      return t('retention.errDays', { field: t(`retention.${f.key}`), min: f.min })
  }
  const att = b.closedAttachmentDays
  if (form.attachmentsOn && (att === 0 || !daysOk(att, ATTACHMENT_MIN)))
    return t('retention.errDays', { field: t('retention.closedAttachments'), min: ATTACHMENT_MIN })
  return RetentionSettings.safeParse(b).success ? '' : t('errors.VALIDATION_FAILED')
}

const { error, loadFailed, loaded, saved, busy, load, save, edited } = useSettingsForm<
  RetentionSettings,
  RetentionSettings
>({ url: '/api/admin/settings/retention', fill, body, validate })

/**
 * Deleting attachments cannot be undone: turning it on, or shortening it, needs a confirmation.
 * Invalid input goes straight to `save`, which shows the error without asking.
 */
function submit() {
  if (!loaded.value || busy.value) return
  const b = body()
  const n = b.closedAttachmentDays
  const stricter = n > 0 && (storedAttachmentDays === 0 || n < storedAttachmentDays)
  if (!validate(b) && stricter && !window.confirm(t('retention.confirm', { n }))) return
  save()
}

const stateText = (days: number) =>
  Number(days) === 0 ? t('retention.forever') : t('retention.afterDays', { n: days })
</script>

<template>
  <section class="mx-auto max-w-2xl space-y-4">
    <h1 class="text-xl font-semibold">{{ $t('retention.title') }}</h1>
    <FormStatus :error="error" :load-failed="loadFailed" :saved="saved" @retry="load" />
    <form
      id="retention-form"
      class="card space-y-4 p-4"
      @submit.prevent="submit"
      @input="edited"
      @change="edited"
    >
      <p class="text-xs text-gray-500">{{ $t('retention.intro') }}</p>
      <div class="grid gap-3 sm:grid-cols-2">
        <label v-for="f in FIELDS" :key="f.key" class="block">
          <span class="label">{{ $t(`retention.${f.key}`) }} · {{ $t('retention.days') }}</span>
          <input
            :id="f.id"
            v-model.number="form[f.key]"
            type="number"
            step="1"
            min="0"
            :max="MAX_DAYS"
            class="input"
          />
          <span class="mt-1 block text-xs text-gray-500">
            {{ $t('retention.daysHint', { min: f.min }) }}
          </span>
          <span class="mt-1 block text-xs font-medium" :data-test="`${f.id}-state`">
            {{ stateText(form[f.key]) }}
          </span>
        </label>
      </div>

      <fieldset class="space-y-3 border-t border-gray-100 pt-3 dark:border-gray-700">
        <legend class="sr-only">{{ $t('retention.closedAttachments') }}</legend>
        <label class="flex items-center gap-2 text-sm font-semibold">
          <input id="ret-att-on" v-model="form.attachmentsOn" type="checkbox" />
          {{ $t('retention.closedAttachments') }}
        </label>
        <template v-if="form.attachmentsOn">
          <p
            role="alert"
            data-test="ret-risk"
            class="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm font-medium text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-300"
          >{{ $t('retention.risk') }}</p>
          <label class="block">
            <span class="label">{{ $t('retention.closedAttachmentDays') }}</span>
            <input
              id="ret-att-days"
              v-model.number="form.attachmentDays"
              type="number"
              step="1"
              :min="ATTACHMENT_MIN"
              :max="MAX_DAYS"
              class="input w-36"
            />
            <span class="mt-1 block text-xs text-gray-500">
              {{ $t('retention.closedAttachmentHint', { min: ATTACHMENT_MIN }) }}
            </span>
          </label>
        </template>
      </fieldset>

      <button class="btn-primary" data-test="save-retention" :disabled="busy || !loaded">
        {{ $t('common.save') }}
      </button>
    </form>
  </section>
</template>
