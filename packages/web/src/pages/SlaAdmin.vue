<script setup lang="ts">
import {
  AutomationSettings,
  type BusinessDay,
  DEFAULT_SLA_TARGETS,
  type Priority,
  SlaSettings,
} from '@sub2api-ticket/shared'
import { computed, reactive } from 'vue'
import { useI18n } from 'vue-i18n'
import FormStatus from '../components/FormStatus.vue'
import { useMinutesText } from '../format'
import { useSettingsForm } from '../settings-form'

const { t } = useI18n()
const minutesText = useMinutesText()

const PRIORITY_ORDER: Priority[] = ['urgent', 'high', 'normal', 'low']
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const TIME = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/

type DayForm = { open: boolean; start: string; end: string }
/** What "custom" starts from when the stored hours are 7×24: weekdays 09:00–18:00. */
const defaultWeek = (): DayForm[] =>
  DAYS.map((_, i) => ({ open: i < 5, start: '09:00', end: '18:00' }))

// --- SLA ----------------------------------------------------------------------------------------
const sla = reactive({
  enabled: true,
  targets: structuredClone(DEFAULT_SLA_TARGETS) as Record<
    Priority,
    { firstResponseMinutes: number; resolveMinutes: number }
  >,
  mode: '24x7' as '24x7' | 'custom',
  week: defaultWeek(),
})

function fillSla(d: SlaSettings) {
  sla.enabled = d.enabled
  for (const p of PRIORITY_ORDER) sla.targets[p] = { ...d.targets[p] }
  sla.mode = d.businessHours.mode
  sla.week =
    d.businessHours.mode === 'custom'
      ? d.businessHours.week.map((day) =>
          day
            ? { open: true, start: day.start, end: day.end }
            : { open: false, start: '09:00', end: '18:00' },
        )
      : defaultWeek()
}

function slaBody(): SlaSettings {
  const targets = Object.fromEntries(
    PRIORITY_ORDER.map((p) => [
      p,
      {
        firstResponseMinutes: Number(sla.targets[p].firstResponseMinutes),
        resolveMinutes: Number(sla.targets[p].resolveMinutes),
      },
    ]),
  ) as SlaSettings['targets']
  return {
    enabled: sla.enabled,
    targets,
    businessHours:
      sla.mode === '24x7'
        ? { mode: '24x7' }
        : {
            mode: 'custom',
            week: sla.week.map(
              (d): BusinessDay => (d.open ? { start: d.start.trim(), end: d.end.trim() } : null),
            ),
          },
  }
}

/** Shown under each open day as soon as it is wrong (not only on save). */
function dayError(d: DayForm): string {
  if (!d.open) return ''
  if (!TIME.test(d.start.trim()) || !TIME.test(d.end.trim()) || d.start.trim() === '24:00')
    return t('sla.errTimeFormat')
  if (d.end.trim() <= d.start.trim()) return t('sla.errEndBeforeStart')
  return ''
}
const dayErrors = computed(() => sla.week.map(dayError))
const noOpenDay = computed(() => sla.mode === 'custom' && !sla.week.some((d) => d.open))
const hoursInvalid = computed(
  () => sla.mode === 'custom' && (noOpenDay.value || dayErrors.value.some(Boolean)),
)

function validateSla(b: SlaSettings): string {
  if (b.businessHours.mode === 'custom') {
    const bad = dayErrors.value.find(Boolean)
    if (bad) return bad
    if (noOpenDay.value) return t('sla.errNoOpenDay')
  }
  const r = SlaSettings.safeParse(b)
  if (r.success) return ''
  return r.error.issues.some((i) => i.path[0] === 'targets')
    ? t('sla.errTarget')
    : t('errors.VALIDATION_FAILED')
}

const slaForm = useSettingsForm<SlaSettings, SlaSettings>({
  url: '/api/admin/settings/sla',
  fill: fillSla,
  body: slaBody,
  validate: validateSla,
})

// --- Automation ---------------------------------------------------------------------------------
const auto = reactive<AutomationSettings>({
  autoResolveDays: 7,
  autoCloseDays: 7,
  autoAssign: 'none',
})

function validateAuto(b: AutomationSettings): string {
  for (const key of ['autoResolveDays', 'autoCloseDays'] as const) {
    const v = b[key]
    if (!Number.isInteger(v) || v < 0 || v > 90)
      return t('settings.errRange', { field: t(`automation.${key}`), min: 0, max: 90 })
  }
  return AutomationSettings.safeParse(b).success ? '' : t('errors.VALIDATION_FAILED')
}

const autoForm = useSettingsForm<AutomationSettings, AutomationSettings>({
  url: '/api/admin/settings/automation',
  fill: (d) => Object.assign(auto, d),
  body: () => ({
    autoResolveDays: Number(auto.autoResolveDays),
    autoCloseDays: Number(auto.autoCloseDays),
    autoAssign: auto.autoAssign,
  }),
  validate: validateAuto,
})
const {
  error: slaError,
  loadFailed: slaLoadFailed,
  loaded: slaLoaded,
  saved: slaSaved,
  busy: slaBusy,
} = slaForm
const {
  error: autoError,
  loadFailed: autoLoadFailed,
  loaded: autoLoaded,
  saved: autoSaved,
  busy: autoBusy,
} = autoForm
</script>

<template>
  <section class="max-w-3xl space-y-6">
    <h1 class="page-title">{{ $t('sla.title') }}</h1>

    <form
      id="sla-form"
      class="card space-y-4 p-4"
      @submit.prevent="slaForm.save"
      @input="slaForm.edited"
      @change="slaForm.edited"
    >
      <FormStatus
        :error="slaError"
        :load-failed="slaLoadFailed"
        :saved="slaSaved"
        @retry="slaForm.load"
      />
      <label class="flex items-center gap-2 text-sm">
        <input id="sla-enabled" v-model="sla.enabled" type="checkbox" />
        {{ $t('sla.enabled') }}
      </label>

      <fieldset>
        <legend class="label">{{ $t('sla.targets') }}</legend>
        <table class="w-full text-left text-sm">
          <thead class="text-xs text-gray-500">
            <tr>
              <th class="py-1 pr-3 font-medium">{{ $t('sla.priority') }}</th>
              <th class="py-1 pr-3 font-medium">{{ $t('sla.firstResponse') }}</th>
              <th class="py-1 font-medium">{{ $t('sla.resolve') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in PRIORITY_ORDER" :key="p">
              <td class="py-1 pr-3">{{ $t(`priority.${p}`) }}</td>
              <td class="py-1 pr-3">
                <input
                  :id="`sla-first-${p}`"
                  v-model.number="sla.targets[p].firstResponseMinutes"
                  type="number"
                  min="1"
                  max="100000"
                  step="1"
                  class="input w-28"
                  :aria-label="`${$t(`priority.${p}`)} ${$t('sla.firstResponse')}`"
                />
                <span class="ml-2 text-xs text-gray-500" :data-test="`dur-first-${p}`">
                  {{ minutesText(Number(sla.targets[p].firstResponseMinutes)) }}
                </span>
              </td>
              <td class="py-1">
                <input
                  :id="`sla-resolve-${p}`"
                  v-model.number="sla.targets[p].resolveMinutes"
                  type="number"
                  min="1"
                  max="1000000"
                  step="1"
                  class="input w-28"
                  :aria-label="`${$t(`priority.${p}`)} ${$t('sla.resolve')}`"
                />
                <span class="ml-2 text-xs text-gray-500" :data-test="`dur-resolve-${p}`">
                  {{ minutesText(Number(sla.targets[p].resolveMinutes)) }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </fieldset>

      <fieldset class="space-y-2 border-t border-gray-100 pt-3 dark:border-dark-700">
        <legend class="label">{{ $t('sla.businessHours') }}</legend>
        <p class="text-xs text-gray-500">{{ $t('sla.businessHoursHint') }}</p>
        <div class="flex gap-4 text-sm">
          <label class="flex items-center gap-2">
            <input id="sla-mode-24x7" v-model="sla.mode" type="radio" name="sla-mode" value="24x7" />
            {{ $t('sla.mode24x7') }}
          </label>
          <label class="flex items-center gap-2">
            <input id="sla-mode-custom" v-model="sla.mode" type="radio" name="sla-mode" value="custom" />
            {{ $t('sla.modeCustom') }}
          </label>
        </div>
        <div v-if="sla.mode === 'custom'" class="space-y-2" data-test="sla-week">
          <p class="text-xs text-gray-500">{{ $t('sla.timeHint') }}</p>
          <div v-for="(d, i) in sla.week" :key="DAYS[i]" class="flex flex-wrap items-center gap-2">
            <label class="flex w-28 items-center gap-2 text-sm">
              <input :id="`sla-day-open-${i}`" v-model="d.open" type="checkbox" />
              {{ $t(`sla.day.${DAYS[i]}`) }}
            </label>
            <input
              :id="`sla-day-start-${i}`"
              v-model="d.start"
              class="input w-24 font-mono"
              maxlength="5"
              placeholder="09:00"
              :disabled="!d.open"
              :aria-label="`${$t(`sla.day.${DAYS[i]}`)} ${$t('sla.start')}`"
            />
            <span class="text-gray-400">–</span>
            <input
              :id="`sla-day-end-${i}`"
              v-model="d.end"
              class="input w-24 font-mono"
              maxlength="5"
              placeholder="18:00"
              :disabled="!d.open"
              :aria-label="`${$t(`sla.day.${DAYS[i]}`)} ${$t('sla.end')}`"
            />
            <span v-if="dayErrors[i]" class="text-xs text-red-600" :data-test="`sla-day-error-${i}`">
              {{ dayErrors[i] }}
            </span>
          </div>
          <p v-if="noOpenDay" class="text-xs text-red-600" data-test="sla-no-open-day">
            {{ $t('sla.errNoOpenDay') }}
          </p>
        </div>
      </fieldset>

      <button
        class="btn-primary"
        data-test="save-sla"
        :disabled="slaBusy || !slaLoaded || hoursInvalid"
      >
        {{ $t('common.save') }}
      </button>
    </form>

    <form
      id="automation-form"
      class="card space-y-4 p-4"
      @submit.prevent="autoForm.save"
      @input="autoForm.edited"
      @change="autoForm.edited"
    >
      <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ $t('automation.title') }}</h2>
      <FormStatus
        :error="autoError"
        :load-failed="autoLoadFailed"
        :saved="autoSaved"
        :saved-text="$t('automation.saved')"
        @retry="autoForm.load"
      />
      <div>
        <label class="label" for="auto-resolve">{{ $t('automation.autoResolveDays') }}</label>
        <input id="auto-resolve" v-model.number="auto.autoResolveDays" type="number" min="0" max="90" step="1" class="input w-28" />
        <span class="mt-1 block text-xs text-gray-500">{{ $t('automation.autoResolveHint') }}</span>
      </div>
      <div>
        <label class="label" for="auto-close">{{ $t('automation.autoCloseDays') }}</label>
        <input id="auto-close" v-model.number="auto.autoCloseDays" type="number" min="0" max="90" step="1" class="input w-28" />
        <span class="mt-1 block text-xs text-gray-500">{{ $t('automation.autoCloseHint') }}</span>
      </div>
      <div>
        <label class="label" for="auto-assign">{{ $t('automation.autoAssign') }}</label>
        <select id="auto-assign" v-model="auto.autoAssign" class="input w-auto">
          <option value="none">{{ $t('automation.assignNone') }}</option>
          <option value="round_robin">{{ $t('automation.assignRoundRobin') }}</option>
        </select>
        <span class="mt-1 block text-xs text-gray-500">{{ $t('automation.autoAssignHint') }}</span>
      </div>
      <button class="btn-primary" data-test="save-automation" :disabled="autoBusy || !autoLoaded">
        {{ $t('common.save') }}
      </button>
    </form>
  </section>
</template>
