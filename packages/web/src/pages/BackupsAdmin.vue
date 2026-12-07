<script setup lang="ts">
import { type BackupDto, BackupSettings } from '@sub2api-ticket/shared'
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '../api'
import {
  backupDocUrl,
  downloadBackup,
  formatBytes,
  freePlanDocUrl,
  isBackupActive,
  isBackupRunning,
  isLimitFailure,
  summaryRows,
  useActivePolling,
} from '../backups'
import FormStatus from '../components/FormStatus.vue'
import { fmtTime, useErrorText } from '../format'
import { useSettingsForm } from '../settings-form'

const LIST = '/api/admin/backups'
const { t, locale } = useI18n()
const errorText = useErrorText()

const guideUrl = computed(() => backupDocUrl(locale.value))
const freePlanUrl = computed(() => freePlanDocUrl(locale.value))

// --- Jobs -------------------------------------------------------------------------------------
const items = ref<BackupDto[]>([])
const error = ref('')
/** Refresh failures are kept apart from action errors, so the next good poll can clear them. */
const listError = ref('')
const notice = ref('')
const busyId = ref('')
const creating = ref(false)
const withAttachments = ref(false)
let loading = false

const anyActive = () => items.value.some(isBackupActive)
const anyRunning = computed(() => items.value.some(isBackupRunning))
const { sync } = useActivePolling(() => load(), anyActive)

/** Refreshes the list; a poll while the previous request is still out is skipped. */
async function load() {
  if (loading) return
  loading = true
  try {
    items.value = (await api<{ items: BackupDto[] }>(LIST)).items
    listError.value = ''
  } catch (e) {
    listError.value = errorText(e)
  } finally {
    loading = false
    sync()
  }
}

async function createNow() {
  if (anyRunning.value) return
  error.value = ''
  notice.value = ''
  creating.value = true
  try {
    const job = await api<BackupDto>(LIST, {
      method: 'POST',
      body: JSON.stringify({ includeAttachments: withAttachments.value }),
    })
    items.value = [job, ...items.value.filter((b) => b.id !== job.id)]
    notice.value = t('backups.created')
    sync()
  } catch (e) {
    error.value = errorText(e)
  } finally {
    creating.value = false
  }
}

async function download(b: BackupDto) {
  error.value = ''
  busyId.value = b.id
  try {
    await downloadBackup(b.id)
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busyId.value = ''
  }
}

async function remove(b: BackupDto) {
  if (!window.confirm(t('backups.deleteConfirm'))) return
  error.value = ''
  busyId.value = b.id
  try {
    await api(`${LIST}/${b.id}`, { method: 'DELETE' })
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busyId.value = ''
  }
  await load()
}

const triggerText = (b: BackupDto) =>
  b.trigger === 'manual' && b.createdBy
    ? t('backups.manualBy', { name: b.createdBy.name })
    : t(`backups.trigger.${b.trigger}`)

function progressText(b: BackupDto): string {
  if (b.status === 'queued') return t('backups.waiting')
  if (b.status !== 'running') return '—'
  const p = b.progress
  const rows = p.table
    ? t('backups.progress', { table: p.table, rows: p.rows })
    : t('backups.progressRows', { rows: p.rows })
  return b.includeAttachments && p.attachments > 0
    ? `${rows} · ${t('backups.progressAttachments', { n: p.attachments })}`
    : rows
}

const STATUS_CLASS: Record<BackupDto['status'], string> = {
  queued: 'text-gray-600 dark:text-gray-300',
  running: 'text-primary',
  done: 'text-teal-700 dark:text-teal-300',
  failed: 'text-red-600 dark:text-red-400',
  deleting: 'text-gray-500',
}

// --- Schedule settings ------------------------------------------------------------------------
const form = reactive({
  enabled: true,
  time: '03:00',
  keep: 30 as number,
  includeAttachments: false,
})
const timezone = ref('')

function fill(d: BackupSettings) {
  form.enabled = d.enabled
  form.time = d.time
  form.keep = d.keep
  form.includeAttachments = d.includeAttachments
}

const body = (): BackupSettings => ({
  enabled: form.enabled,
  time: form.time.trim(),
  keep: Number(form.keep),
  includeAttachments: form.includeAttachments,
})

function validate(b: BackupSettings): string {
  const s = BackupSettings.shape
  if (!s.time.safeParse(b.time).success) return t('backups.errTime')
  if (!s.keep.safeParse(b.keep).success)
    return t('settings.errRange', { field: t('backups.keep'), min: 1, max: 365 })
  return BackupSettings.safeParse(b).success ? '' : t('errors.VALIDATION_FAILED')
}

const {
  error: settingsError,
  loadFailed,
  loaded,
  saved,
  busy,
  load: loadSettings,
  save,
  edited,
} = useSettingsForm<BackupSettings, BackupSettings>({
  url: '/api/admin/settings/backup',
  fill,
  body,
  validate,
})

onMounted(async () => {
  load()
  // The schedule runs in the site time zone; only shown, it is edited in General settings.
  try {
    timezone.value = (await api<{ timezone: string }>('/api/admin/settings/general')).timezone
  } catch {
    timezone.value = ''
  }
})
</script>

<template>
  <section class="max-w-6xl space-y-6">
    <h1 class="page-title">{{ $t('backups.title') }}</h1>

    <div
      role="note"
      data-test="backup-notice"
      class="card border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
    >
      {{ $t('backups.notice') }}
      <a :href="guideUrl" target="_blank" rel="noopener noreferrer" class="ml-1 underline">
        {{ $t('backups.guide') }}
      </a>
    </div>

    <div class="card space-y-3 p-4">
      <div class="flex flex-wrap items-center gap-3">
        <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ $t('backups.jobs') }}</h2>
        <label class="ml-auto flex items-center gap-2 text-sm">
          <input id="bk-now-attachments" v-model="withAttachments" type="checkbox" />
          {{ $t('backups.includeAttachments') }}
        </label>
        <button
          type="button"
          class="btn-primary"
          data-test="backup-now"
          :disabled="creating || anyRunning"
          @click="createNow"
        >
          {{ creating ? $t('backups.creating') : $t('backups.create') }}
        </button>
        <button type="button" class="btn-ghost" data-test="backup-refresh" @click="load">
          {{ $t('backups.refresh') }}
        </button>
      </div>
      <p v-if="withAttachments" class="text-xs text-gray-500">{{ $t('backups.attachmentsHint') }}</p>
      <p v-if="error" class="error-text" data-test="backup-error">{{ error }}</p>
      <p v-if="listError" class="error-text" data-test="backup-list-error">{{ listError }}</p>
      <p
        v-if="notice"
        role="status"
        class="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800 dark:bg-teal-950 dark:text-teal-300"
      >
        {{ notice }}
      </p>

      <div class="overflow-x-auto">
        <table class="w-full text-left text-sm">
          <thead class="border-b border-gray-100 text-xs text-gray-500 dark:border-dark-700">
            <tr>
              <th class="px-3 py-2">{{ $t('backups.col.time') }}</th>
              <th class="px-3 py-2">{{ $t('backups.col.trigger') }}</th>
              <th class="px-3 py-2">{{ $t('backups.col.status') }}</th>
              <th class="px-3 py-2">{{ $t('backups.col.progress') }}</th>
              <th class="px-3 py-2 text-right">{{ $t('backups.col.size') }}</th>
              <th class="px-3 py-2 text-right">{{ $t('backups.col.rows') }}</th>
              <th class="px-3 py-2 text-right">{{ $t('backups.col.attachments') }}</th>
              <th class="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            <tr v-if="!items.length">
              <td colspan="8" class="px-3 py-6 text-center text-gray-500">
                {{ $t('backups.empty') }}
              </td>
            </tr>
            <template v-for="b in items" :key="b.id">
              <tr
                data-test="backup-row"
                class="border-b border-gray-100 last:border-0 dark:border-dark-700/50"
              >
                <td class="whitespace-nowrap px-3 py-2">{{ fmtTime(b.createdAt) }}</td>
                <td class="px-3 py-2">{{ triggerText(b) }}</td>
                <td class="whitespace-nowrap px-3 py-2" :class="STATUS_CLASS[b.status]">
                  {{ $t(`backups.status.${b.status}`) }}
                </td>
                <td class="px-3 py-2 text-xs text-gray-600 dark:text-gray-300">
                  {{ progressText(b) }}
                </td>
                <td class="whitespace-nowrap px-3 py-2 text-right">
                  {{ b.sizeBytes > 0 ? formatBytes(b.sizeBytes) : '—' }}
                </td>
                <td class="px-3 py-2 text-right" data-test="backup-rows">
                  {{ summaryRows(b) ?? '—' }}
                </td>
                <td class="px-3 py-2 text-right" data-test="backup-attachments">
                  {{ b.summary ? b.summary.attachments.count : '—' }}
                </td>
                <td class="whitespace-nowrap px-3 py-2 text-right">
                  <button
                    v-if="b.status === 'done'"
                    type="button"
                    class="btn-ghost"
                    data-test="backup-download"
                    :disabled="busyId === b.id"
                    @click="download(b)"
                  >
                    {{ $t('backups.download') }}
                  </button>
                  <button
                    v-if="b.status !== 'deleting'"
                    type="button"
                    class="btn-ghost text-red-600 dark:text-red-400"
                    data-test="backup-delete"
                    :disabled="busyId === b.id"
                    @click="remove(b)"
                  >
                    {{ $t('common.delete') }}
                  </button>
                </td>
              </tr>
              <tr v-if="b.status === 'failed' && b.error" class="border-b border-gray-100 dark:border-dark-700/50">
                <td colspan="8" class="px-3 pb-3">
                  <p
                    data-test="backup-failure"
                    class="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-800 dark:bg-red-950 dark:text-red-300"
                  >
                    <template v-if="isLimitFailure(b)">
                      {{ $t(`backups.failure.${b.error.code}`) }}
                      <a
                        :href="freePlanUrl"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="ml-1 underline"
                      >
                        {{ $t('backups.freePlanLink') }}
                      </a>
                    </template>
                    <template v-else>
                      {{ $t('backups.failure.STEP_FAILED', { message: b.error.message }) }}
                    </template>
                  </p>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>

    <div class="max-w-2xl space-y-3">
      <FormStatus
        :error="settingsError"
        :load-failed="loadFailed"
        :saved="saved"
        @retry="loadSettings"
      />
      <form
        id="backup-settings-form"
        class="card space-y-4 p-4"
        @submit.prevent="save"
        @input="edited"
        @change="edited"
      >
        <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ $t('backups.schedule') }}</h2>
        <label class="flex items-center gap-2 text-sm">
          <input id="bk-enabled" v-model="form.enabled" type="checkbox" />
          {{ $t('backups.enabled') }}
        </label>
        <div>
          <label class="label" for="bk-time">{{ $t('backups.time') }}</label>
          <div class="flex flex-wrap items-center gap-3">
            <input id="bk-time" v-model="form.time" type="time" class="input w-36" />
            <span v-if="timezone" class="text-xs text-gray-500" data-test="backup-timezone">
              {{ $t('backups.timezone', { tz: timezone }) }}
            </span>
          </div>
        </div>
        <label class="block">
          <span class="label">{{ $t('backups.keep') }}</span>
          <input
            id="bk-keep"
            v-model.number="form.keep"
            type="number"
            step="1"
            min="1"
            max="365"
            class="input w-36"
          />
          <span class="mt-1 block text-xs text-gray-500">{{ $t('backups.keepHint') }}</span>
        </label>
        <div>
          <label class="flex items-center gap-2 text-sm">
            <input id="bk-attachments" v-model="form.includeAttachments" type="checkbox" />
            {{ $t('backups.scheduleAttachments') }}
          </label>
          <span class="mt-1 block text-xs text-gray-500">{{ $t('backups.attachmentsHint') }}</span>
        </div>
        <button
          class="btn-primary"
          data-test="save-backup-settings"
          :disabled="busy || !loaded"
        >
          {{ $t('common.save') }}
        </button>
      </form>
    </div>
  </section>
</template>
