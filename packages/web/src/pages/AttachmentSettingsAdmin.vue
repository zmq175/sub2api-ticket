<script setup lang="ts">
import { type AttachmentSettings, MiB } from '@sub2api-ticket/shared'
import { onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '../api'
import { useErrorText } from '../format'

const { t } = useI18n()
const errorText = useErrorText()
const error = ref('')
const saved = ref(false)
const busy = ref(false)
/** Saving is only allowed once the stored settings loaded: never overwrite them with defaults. */
const loaded = ref(false)
const loadFailed = ref(false)
const form = reactive({ maxMb: 10, maxPerMessage: 6, dailyMb: 100, compress: true })

const URL_PATH = '/api/admin/settings/attachments'

function fill(s: AttachmentSettings) {
  form.maxMb = s.maxBytes / MiB
  form.maxPerMessage = s.maxPerMessage
  form.dailyMb = s.dailyBytesPerUser / MiB
  form.compress = s.clientCompression
}

async function load() {
  error.value = ''
  loadFailed.value = false
  try {
    fill(await api<AttachmentSettings>(URL_PATH))
    loaded.value = true
  } catch (e) {
    error.value = errorText(e)
    loadFailed.value = true
  }
}

// Mirrors the AttachmentSettings bounds in @sub2api-ticket/shared.
function validate(s: AttachmentSettings): string {
  if (!Number.isFinite(s.maxBytes) || s.maxBytes < 100 * 1024 || s.maxBytes > 25 * MiB)
    return t('attachmentSettings.errMax')
  if (!Number.isInteger(s.maxPerMessage) || s.maxPerMessage < 1 || s.maxPerMessage > 20)
    return t('attachmentSettings.errPerMessage')
  if (
    !Number.isFinite(s.dailyBytesPerUser) ||
    s.dailyBytesPerUser < MiB ||
    s.dailyBytesPerUser > 10 * 1024 * MiB
  )
    return t('attachmentSettings.errDaily')
  return ''
}

async function save() {
  if (!loaded.value) return
  error.value = ''
  saved.value = false
  const body: AttachmentSettings = {
    maxBytes: Math.round(Number(form.maxMb) * MiB),
    maxPerMessage: Number(form.maxPerMessage),
    dailyBytesPerUser: Math.round(Number(form.dailyMb) * MiB),
    clientCompression: form.compress,
  }
  const bad = validate(body)
  if (bad) {
    error.value = bad
    return
  }
  busy.value = true
  try {
    fill(await api<AttachmentSettings>(URL_PATH, { method: 'PUT', body: JSON.stringify(body) }))
    saved.value = true
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

onMounted(load)
</script>

<template>
  <section class="mx-auto max-w-xl">
    <h1 class="mb-4 text-xl font-semibold">{{ $t('attachmentSettings.title') }}</h1>
    <p v-if="error" class="error-text mb-3">
      {{ error }}
      <button
        v-if="loadFailed"
        type="button"
        class="btn-ghost ml-2"
        data-test="att-settings-retry"
        @click="load"
      >
        {{ $t('common.retry') }}
      </button>
    </p>
    <p
      v-if="saved"
      role="status"
      class="mb-3 rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800 dark:bg-teal-950 dark:text-teal-300"
    >
      {{ $t('attachmentSettings.saved') }}
    </p>
    <form
      class="card space-y-4 p-4"
      @submit.prevent="save"
      @input="saved = false"
      @change="saved = false"
    >
      <div>
        <label class="label" for="att-max-mb">{{ $t('attachmentSettings.maxMb') }}</label>
        <input id="att-max-mb" v-model.number="form.maxMb" type="number" step="any" class="input" />
        <span class="mt-1 block text-xs text-gray-500">{{ $t('attachmentSettings.maxHint') }}</span>
      </div>
      <div>
        <label class="label" for="att-per-message">{{ $t('attachmentSettings.perMessage') }}</label>
        <input
          id="att-per-message"
          v-model.number="form.maxPerMessage"
          type="number"
          step="1"
          class="input"
        />
        <span class="mt-1 block text-xs text-gray-500">{{ $t('attachmentSettings.perMessageHint') }}</span>
      </div>
      <div>
        <label class="label" for="att-daily-mb">{{ $t('attachmentSettings.dailyMb') }}</label>
        <input id="att-daily-mb" v-model.number="form.dailyMb" type="number" step="any" class="input" />
        <span class="mt-1 block text-xs text-gray-500">{{ $t('attachmentSettings.dailyHint') }}</span>
      </div>
      <label class="flex items-center gap-2 text-sm">
        <input id="att-compress" v-model="form.compress" type="checkbox" />
        {{ $t('attachmentSettings.compression') }}
      </label>
      <button class="btn-primary" :disabled="busy || !loaded">{{ $t('common.save') }}</button>
    </form>
  </section>
</template>
