<script setup lang="ts">
import {
  GeneralSettings,
  type GeneralSettingsDto,
  LOGO_MAX_BYTES,
  LOGO_MIME_TYPES,
  type Sub2apiCheckDto,
} from '@sub2api-ticket/shared'
import { computed, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ApiError, api } from '../api'
import FormStatus from '../components/FormStatus.vue'
import { useErrorText } from '../format'
import { useSettingsForm } from '../settings-form'
import { loadPublicSite } from '../site'

const URL_PATH = '/api/admin/settings/general'
const { t } = useI18n()
const errorText = useErrorText()

const form = reactive<GeneralSettings>({
  siteName: '',
  primaryColor: '#14b8a6',
  defaultLocale: 'zh',
  timezone: 'UTC',
  openInSiteUrl: '',
})
const info = reactive({ hasLogo: false, sub2apiBaseUrl: '', logoStamp: 0 })

function fill(d: GeneralSettingsDto) {
  form.siteName = d.siteName
  form.primaryColor = d.primaryColor
  form.defaultLocale = d.defaultLocale
  form.timezone = d.timezone
  form.openInSiteUrl = d.openInSiteUrl
  info.hasLogo = d.hasLogo
  info.sub2apiBaseUrl = d.sub2apiBaseUrl
  info.logoStamp = Date.now()
}

const body = (): GeneralSettings => ({
  siteName: form.siteName.trim(),
  primaryColor: form.primaryColor.trim(),
  defaultLocale: form.defaultLocale,
  timezone: form.timezone.trim(),
  openInSiteUrl: form.openInSiteUrl.trim(),
})

function validate(b: GeneralSettings): string {
  const s = GeneralSettings.shape
  if (!s.siteName.safeParse(b.siteName).success) return t('generalSettings.errSiteName')
  if (!s.primaryColor.safeParse(b.primaryColor).success) return t('generalSettings.errColor')
  if (!s.timezone.safeParse(b.timezone).success) return t('generalSettings.errTimezone')
  if (!s.openInSiteUrl.safeParse(b.openInSiteUrl).success) return t('generalSettings.errUrl')
  return GeneralSettings.safeParse(b).success ? '' : t('errors.VALIDATION_FAILED')
}

const settings = useSettingsForm<GeneralSettingsDto, GeneralSettings>({
  url: URL_PATH,
  fill,
  body,
  validate,
  // The header, theme color and default language come from the public site info.
  onSaved: () => loadPublicSite(true),
})
const { error, loadFailed, loaded, saved, busy, load, save, edited } = settings

const timezones = computed(() => {
  try {
    return Intl.supportedValuesOf('timeZone')
  } catch {
    return []
  }
})
const colorOk = computed(() => /^#[0-9a-f]{6}$/i.test(form.primaryColor.trim()))

// --- Logo -----------------------------------------------------------------------------------
const logoError = ref('')
const logoSaved = ref(false)
const logoBusy = ref(false)
const logoSrc = computed(() => (info.hasLogo ? `/api/public/logo?v=${info.logoStamp}` : null))

async function logoRequest(init: RequestInit) {
  logoError.value = ''
  logoSaved.value = false
  logoBusy.value = true
  try {
    fill(await api<GeneralSettingsDto>(`${URL_PATH}/logo`, init))
    logoSaved.value = true
    loadPublicSite(true)
  } catch (e) {
    // The global body limit may answer 413 before the logo check does: same message.
    logoError.value =
      e instanceof ApiError && e.status === 413 ? t('errors.LOGO_INVALID') : errorText(e)
  } finally {
    logoBusy.value = false
  }
}

function onLogoPicked(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (!(LOGO_MIME_TYPES as readonly string[]).includes(file.type) || file.size > LOGO_MAX_BYTES) {
    logoSaved.value = false
    logoError.value = t('errors.LOGO_INVALID')
    return
  }
  logoRequest({ method: 'PUT', body: file, headers: { 'Content-Type': file.type } })
}

const deleteLogo = () => logoRequest({ method: 'DELETE' })

// --- sub2api connectivity ---------------------------------------------------------------------
const check = ref<{ ok: boolean; text: string } | null>(null)
const checkBusy = ref(false)
async function checkSub2api() {
  checkBusy.value = true
  check.value = null
  try {
    const r = await api<Sub2apiCheckDto>(`${URL_PATH}/check-sub2api`, { method: 'POST' })
    check.value = r.ok
      ? { ok: true, text: t('generalSettings.checkOk', { status: r.status, ms: r.latencyMs }) }
      : {
          ok: false,
          text: t('generalSettings.checkFail', {
            ms: r.latencyMs,
            error: r.error ?? (r.status == null ? '—' : `HTTP ${r.status}`),
          }),
        }
  } catch (e) {
    check.value = { ok: false, text: errorText(e) }
  } finally {
    checkBusy.value = false
  }
}
</script>

<template>
  <section class="max-w-2xl space-y-6">
    <h1 class="page-title">{{ $t('generalSettings.title') }}</h1>
    <FormStatus :error="error" :load-failed="loadFailed" :saved="saved" @retry="load" />

    <form
      id="general-form"
      class="card space-y-4 p-4"
      @submit.prevent="save"
      @input="edited"
      @change="edited"
    >
      <label class="block">
        <span class="label">{{ $t('generalSettings.siteName') }}</span>
        <input id="gen-site-name" v-model="form.siteName" class="input" maxlength="60" />
      </label>
      <div>
        <label class="label" for="gen-color">{{ $t('generalSettings.primaryColor') }}</label>
        <div class="flex items-center gap-2">
          <input
            id="gen-color-picker"
            type="color"
            class="h-9 w-12 cursor-pointer rounded border border-gray-300 dark:border-dark-600"
            :value="colorOk ? form.primaryColor.trim() : '#14b8a6'"
            :aria-label="$t('generalSettings.primaryColor')"
            @input="form.primaryColor = ($event.target as HTMLInputElement).value"
          />
          <input id="gen-color" v-model="form.primaryColor" class="input w-36 font-mono" maxlength="7" />
        </div>
        <span class="mt-1 block text-xs text-gray-500">{{ $t('generalSettings.primaryColorHint') }}</span>
      </div>
      <div>
        <label class="label" for="gen-locale">{{ $t('generalSettings.defaultLocale') }}</label>
        <select id="gen-locale" v-model="form.defaultLocale" class="input">
          <option value="zh">中文</option>
          <option value="en">English</option>
        </select>
        <span class="mt-1 block text-xs text-gray-500">{{ $t('generalSettings.defaultLocaleHint') }}</span>
      </div>
      <div>
        <label class="label" for="gen-timezone">{{ $t('generalSettings.timezone') }}</label>
        <input id="gen-timezone" v-model="form.timezone" class="input" list="gen-timezones" />
        <datalist id="gen-timezones">
          <option v-for="z in timezones" :key="z" :value="z" />
        </datalist>
        <span class="mt-1 block text-xs text-gray-500">{{ $t('generalSettings.timezoneHint') }}</span>
      </div>
      <div>
        <label class="label" for="gen-open-url">{{ $t('generalSettings.openInSiteUrl') }}</label>
        <input
          id="gen-open-url"
          v-model="form.openInSiteUrl"
          type="url"
          class="input"
          :placeholder="info.sub2apiBaseUrl"
        />
        <span class="mt-1 block text-xs text-gray-500">
          {{ $t('generalSettings.openInSiteUrlHint', { url: info.sub2apiBaseUrl }) }}
        </span>
      </div>
      <button class="btn-primary" data-test="save-general" :disabled="busy || !loaded">
        {{ $t('common.save') }}
      </button>
    </form>

    <div class="card space-y-3 p-4">
      <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ $t('generalSettings.logo') }}</h2>
      <div class="flex flex-wrap items-center gap-3">
        <img
          v-if="logoSrc"
          :src="logoSrc"
          alt=""
          data-test="logo-preview"
          class="h-12 max-w-48 rounded border border-gray-200 object-contain p-1 dark:border-dark-700"
        />
        <span v-else class="text-sm text-gray-500">{{ $t('generalSettings.logoNone') }}</span>
        <label class="btn-ghost cursor-pointer" :class="{ 'pointer-events-none opacity-50': logoBusy || !loaded }">
          {{ $t('generalSettings.logoUpload') }}
          <input
            id="gen-logo-file"
            type="file"
            class="sr-only"
            :accept="LOGO_MIME_TYPES.join(',')"
            :disabled="logoBusy || !loaded"
            @change="onLogoPicked"
          />
        </label>
        <button
          v-if="info.hasLogo"
          type="button"
          class="btn-danger"
          data-test="logo-delete"
          :disabled="logoBusy"
          @click="deleteLogo"
        >
          {{ $t('generalSettings.logoDelete') }}
        </button>
      </div>
      <span class="block text-xs text-gray-500">{{ $t('generalSettings.logoHint') }}</span>
      <p v-if="logoError" class="error-text" data-test="logo-error">{{ logoError }}</p>
      <p v-if="logoSaved" role="status" class="text-sm text-teal-700 dark:text-teal-300">
        {{ $t('generalSettings.logoSaved') }}
      </p>
    </div>

    <div class="card space-y-3 p-4">
      <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ $t('generalSettings.sub2api') }}</h2>
      <div>
        <span class="label">{{ $t('generalSettings.sub2apiBaseUrl') }}</span>
        <code class="text-sm" data-test="sub2api-url">{{ info.sub2apiBaseUrl || '—' }}</code>
      </div>
      <button
        type="button"
        class="btn-ghost"
        data-test="check-sub2api"
        :disabled="checkBusy"
        @click="checkSub2api"
      >
        {{ checkBusy ? $t('generalSettings.checking') : $t('generalSettings.check') }}
      </button>
      <p
        v-if="check"
        role="status"
        data-test="check-result"
        class="text-sm"
        :class="check.ok ? 'text-teal-700 dark:text-teal-300' : 'error-text'"
      >
        {{ check.text }}
      </p>
    </div>
  </section>
</template>
