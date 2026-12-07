<script setup lang="ts">
import type {
  EmailProvider,
  EmailSettingsDto,
  EmailSettingsPut,
  LinksRevokeDto,
  Locale,
  NotificationSettings,
  SmtpSecure,
} from '@sub2api-ticket/shared'
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ApiError, api } from '../api'
import { auth } from '../auth'
import { useErrorText } from '../format'

const { t } = useI18n()
const errorText = useErrorText()

const EMAIL_URL = '/api/admin/email/settings'
const NOTIF_URL = '/api/admin/email/notifications'

const error = ref('')
const loadFailed = ref(false)
/** Saving is only allowed once the stored values loaded: never overwrite them with defaults. */
const emailLoaded = ref(false)
const notifLoaded = ref(false)
const emailSaved = ref(false)
const notifSaved = ref(false)
const emailBusy = ref(false)
const notifBusy = ref(false)

const available = ref<EmailSettingsDto['available']>({
  smtpSecure: [],
  resend: false,
  cloudflare: false,
  blockedPorts: [],
})
/** Host and user name as stored: the saved password belongs to them (see passwordWillReset). */
const savedAccount = ref<{ host: string; username: string } | null>(null)
const form = reactive({
  enabled: false,
  provider: null as EmailProvider | null,
  fromName: '',
  fromAddress: '',
  replyTo: '',
  host: '',
  port: 587,
  secure: 'starttls' as SmtpSecure,
  username: '',
  password: '',
  passwordSet: false,
  clearPassword: false,
  resendKey: '',
  resendKeySet: false,
  clearResendKey: false,
})
/**
 * `siteName` and `openInSiteUrl` moved to the General page: they are not edited here, only sent back
 * as loaded (the P3 endpoint still requires them; the server prefers the General values).
 */
const notif = reactive<NotificationSettings>({
  linksEnabled: true,
  coalesceSeconds: 120,
  siteName: '',
  openInSiteUrl: '',
  defaultLocale: 'zh' as Locale,
})
const testTo = ref(auth.user?.email ?? '')
const testBusy = ref(false)
const testResult = ref<{ ok: boolean; text: string } | null>(null)

function fillEmail(s: EmailSettingsDto) {
  available.value = s.available
  form.enabled = s.enabled
  form.provider = s.provider
  form.fromName = s.fromName
  form.fromAddress = s.fromAddress
  form.replyTo = s.replyTo
  form.host = s.smtp?.host ?? ''
  // A fresh form: STARTTLS on 587 when offered (implicit TLS on 587 never works).
  form.secure =
    s.smtp?.secure ??
    (s.available.smtpSecure.includes('starttls') ? 'starttls' : s.available.smtpSecure[0]) ??
    'starttls'
  form.port = s.smtp?.port ?? DEFAULT_PORT[form.secure] ?? 587
  form.username = s.smtp?.username ?? ''
  form.passwordSet = s.smtp?.passwordSet ?? false
  savedAccount.value = s.smtp ? { host: s.smtp.host, username: s.smtp.username } : null
  form.resendKeySet = s.resendApiKeySet
  form.password = ''
  form.resendKey = ''
  form.clearPassword = false
  form.clearResendKey = false
}
function fillNotif(s: NotificationSettings) {
  Object.assign(notif, s)
}

async function load() {
  error.value = ''
  loadFailed.value = false
  const results = await Promise.allSettled([
    api<EmailSettingsDto>(EMAIL_URL).then((s) => {
      fillEmail(s)
      emailLoaded.value = true
    }),
    api<NotificationSettings>(NOTIF_URL).then((s) => {
      fillNotif(s)
      notifLoaded.value = true
    }),
  ])
  const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined
  if (failed) {
    error.value = errorText(failed.reason)
    loadFailed.value = true
  }
}

const providers = computed(() => [
  {
    id: 'smtp' as const,
    ok: available.value.smtpSecure.length > 0,
    why: t('emailSettings.smtpUnavailable'),
  },
  { id: 'resend' as const, ok: available.value.resend, why: t('emailSettings.resendUnavailable') },
  {
    id: 'cloudflare' as const,
    ok: available.value.cloudflare,
    why: t('emailSettings.cloudflareUnavailable'),
  },
])
/** The server clears a saved password when the host or user name changes without a new one. */
const passwordWillReset = computed(() => {
  const saved = savedAccount.value
  if (!form.passwordSet || !saved || form.password || form.clearPassword) return false
  return (
    form.host.trim().toLowerCase() !== saved.host.toLowerCase() || form.username !== saved.username
  )
})
const portBlocked = computed(() => available.value.blockedPorts.includes(Number(form.port)))

/** A stored value this runtime cannot use stays visible (disabled) instead of a blank select. */
const secureUnsupported = computed(
  () => !!form.host && !available.value.smtpSecure.includes(form.secure),
)
const secureLabel = (s: SmtpSecure) =>
  t(`emailSettings.secure${s === 'tls' ? 'Tls' : s === 'starttls' ? 'Starttls' : 'None'}`)

/** The usual port per encryption; a port still at one of these follows the encryption choice. */
const DEFAULT_PORT: Partial<Record<SmtpSecure, number>> = { tls: 465, starttls: 587 }
const DEFAULT_PORTS = new Set<unknown>(['', 25, 465, 587])

/** User changed the encryption (never called when stored settings load). */
function onSecureChange() {
  const port = DEFAULT_PORT[form.secure]
  if (port && DEFAULT_PORTS.has(form.port)) form.port = port
}

/** Blank keeps the stored secret (key omitted); "Clear" sends null. */
function secretField(value: string, clear: boolean): string | null | undefined {
  if (clear) return null
  return value === '' ? undefined : value
}

async function saveEmail() {
  if (!emailLoaded.value) return
  error.value = ''
  emailSaved.value = false
  let smtp: EmailSettingsPut['smtp'] = null
  if (form.host.trim()) {
    smtp = {
      host: form.host.trim(),
      port: Number(form.port),
      secure: form.secure,
      username: form.username,
    }
    const pw = secretField(form.password, form.clearPassword)
    if (pw !== undefined) smtp.password = pw
  }
  const body: EmailSettingsPut = {
    enabled: form.enabled,
    provider: form.provider,
    fromName: form.fromName,
    fromAddress: form.fromAddress,
    replyTo: form.replyTo,
    smtp,
  }
  const key = secretField(form.resendKey, form.clearResendKey)
  if (key !== undefined) body.resendApiKey = key
  emailBusy.value = true
  try {
    fillEmail(await api<EmailSettingsDto>(EMAIL_URL, { method: 'PUT', body: JSON.stringify(body) }))
    emailSaved.value = true
  } catch (e) {
    error.value = errorText(e)
  } finally {
    emailBusy.value = false
  }
}

async function saveNotif() {
  if (!notifLoaded.value) return
  error.value = ''
  notifSaved.value = false
  notifBusy.value = true
  try {
    const body = { ...notif, coalesceSeconds: Number(notif.coalesceSeconds) }
    fillNotif(
      await api<NotificationSettings>(NOTIF_URL, { method: 'PUT', body: JSON.stringify(body) }),
    )
    notifSaved.value = true
  } catch (e) {
    error.value = errorText(e)
  } finally {
    notifBusy.value = false
  }
}

// --- Revoke every email link (two steps) -----------------------------------------------------
const revokeAsk = ref(false)
const revokeBusy = ref(false)
const revokeResult = ref<{ ok: boolean; text: string } | null>(null)

async function revokeLinks() {
  revokeBusy.value = true
  revokeResult.value = null
  try {
    await api<LinksRevokeDto>('/api/admin/links/revoke', { method: 'POST' })
    revokeResult.value = { ok: true, text: t('emailSettings.revokeDone') }
  } catch (e) {
    revokeResult.value = { ok: false, text: errorText(e) }
  } finally {
    revokeBusy.value = false
    revokeAsk.value = false
  }
}

async function sendTest() {
  testBusy.value = true
  testResult.value = null
  try {
    await api('/api/admin/email/test', {
      method: 'POST',
      body: JSON.stringify({ to: testTo.value.trim() }),
    })
    testResult.value = { ok: true, text: t('emailSettings.testOk') }
  } catch (e) {
    // The server message carries the SMTP/provider reason (never the password).
    const reason = e instanceof ApiError && e.message ? `: ${e.message}` : ''
    testResult.value = { ok: false, text: `${errorText(e)}${reason}` }
  } finally {
    testBusy.value = false
  }
}

onMounted(load)
</script>

<template>
  <section class="max-w-2xl space-y-6">
    <h1 class="page-title">{{ $t('emailSettings.title') }}</h1>
    <p v-if="error" class="error-text">
      {{ error }}
      <button v-if="loadFailed" type="button" class="btn-ghost ml-2" data-test="email-retry" @click="load">
        {{ $t('common.retry') }}
      </button>
    </p>

    <form
      id="email-form"
      class="card space-y-4 p-4"
      @submit.prevent="saveEmail"
      @input="emailSaved = false"
      @change="emailSaved = false"
    >
      <p
        v-if="emailSaved"
        role="status"
        class="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800 dark:bg-teal-950 dark:text-teal-300"
      >
        {{ $t('emailSettings.saved') }}
      </p>
      <label class="flex items-center gap-2 text-sm">
        <input id="email-enabled" v-model="form.enabled" type="checkbox" />
        {{ $t('emailSettings.enabled') }}
      </label>

      <fieldset class="space-y-1">
        <legend class="label">{{ $t('emailSettings.provider') }}</legend>
        <div v-for="p in providers" :key="p.id">
          <label class="flex items-center gap-2 text-sm" :class="p.ok ? '' : 'text-gray-400'">
            <input
              :id="`provider-${p.id}`"
              v-model="form.provider"
              type="radio"
              name="provider"
              :value="p.id"
              :disabled="!p.ok"
            />
            {{ $t(`emailSettings.${p.id}`) }}
          </label>
          <span v-if="!p.ok" class="ml-6 block text-xs text-gray-500">{{ p.why }}</span>
        </div>
      </fieldset>

      <fieldset class="space-y-3 border-t border-gray-100 pt-3 dark:border-dark-700">
        <legend class="label">{{ $t('emailSettings.smtpTitle') }}</legend>
        <div class="grid gap-3 sm:grid-cols-[1fr_6rem_10rem]">
          <label class="block">
            <span class="label">{{ $t('emailSettings.host') }}</span>
            <input id="smtp-host" v-model="form.host" class="input" />
          </label>
          <label class="block">
            <span class="label">{{ $t('emailSettings.port') }}</span>
            <input id="smtp-port" v-model.number="form.port" type="number" class="input" />
          </label>
          <label class="block">
            <span class="label">{{ $t('emailSettings.secure') }}</span>
            <select id="smtp-secure" v-model="form.secure" class="input" @change="onSecureChange">
              <option v-if="secureUnsupported" :value="form.secure" disabled>
                {{ secureLabel(form.secure) }} — {{ $t('emailSettings.secureUnsupported') }}
              </option>
              <option v-for="s in available.smtpSecure" :key="s" :value="s">
                {{ secureLabel(s) }}
              </option>
            </select>
          </label>
        </div>
        <p v-if="portBlocked" class="error-text text-xs" data-test="port-blocked">
          {{ $t('emailSettings.portBlocked', { port: Number(form.port) }) }}
        </p>
        <label class="block">
          <span class="label">{{ $t('emailSettings.username') }}</span>
          <input id="smtp-username" v-model="form.username" class="input" autocomplete="off" />
        </label>
        <div>
          <label class="label" for="smtp-password">{{ $t('emailSettings.password') }}</label>
          <div class="flex gap-2">
            <input
              id="smtp-password"
              v-model="form.password"
              type="password"
              class="input"
              autocomplete="new-password"
              :placeholder="form.passwordSet ? $t('emailSettings.passwordSet') : $t('emailSettings.passwordUnset')"
              @input="form.clearPassword = false"
            />
            <button
              type="button"
              class="btn-ghost"
              data-test="clear-password"
              :disabled="!form.passwordSet && !form.password"
              @click="(form.clearPassword = true), (form.password = '')"
            >
              {{ $t('emailSettings.clear') }}
            </button>
          </div>
          <span v-if="form.clearPassword" class="mt-1 block text-xs text-amber-700">
            {{ $t('emailSettings.willClear') }}
          </span>
          <span
            v-else-if="passwordWillReset"
            class="mt-1 block text-xs text-amber-700"
            data-test="password-reset-hint"
          >
            {{ $t('emailSettings.passwordResetOnChange') }}
          </span>
        </div>
      </fieldset>

      <div class="border-t border-gray-100 pt-3 dark:border-dark-700">
        <label class="label" for="resend-key">{{ $t('emailSettings.resendKey') }}</label>
        <div class="flex gap-2">
          <input
            id="resend-key"
            v-model="form.resendKey"
            type="password"
            class="input"
            autocomplete="new-password"
            :placeholder="form.resendKeySet ? $t('emailSettings.passwordSet') : $t('emailSettings.passwordUnset')"
            @input="form.clearResendKey = false"
          />
          <button
            type="button"
            class="btn-ghost"
            data-test="clear-resend-key"
            :disabled="!form.resendKeySet && !form.resendKey"
            @click="(form.clearResendKey = true), (form.resendKey = '')"
          >
            {{ $t('emailSettings.clear') }}
          </button>
        </div>
        <span v-if="form.clearResendKey" class="mt-1 block text-xs text-amber-700">
          {{ $t('emailSettings.willClear') }}
        </span>
      </div>

      <fieldset class="space-y-3 border-t border-gray-100 pt-3 dark:border-dark-700">
        <legend class="label">{{ $t('emailSettings.sender') }}</legend>
        <label class="block">
          <span class="label">{{ $t('emailSettings.fromName') }}</span>
          <input id="from-name" v-model="form.fromName" class="input" />
        </label>
        <label class="block">
          <span class="label">{{ $t('emailSettings.fromAddress') }}</span>
          <input id="from-address" v-model="form.fromAddress" type="email" class="input" />
        </label>
        <label class="block">
          <span class="label">{{ $t('emailSettings.replyTo') }}</span>
          <input id="reply-to" v-model="form.replyTo" type="email" class="input" />
        </label>
      </fieldset>

      <button class="btn-primary" data-test="save-email" :disabled="emailBusy || !emailLoaded">
        {{ $t('common.save') }}
      </button>
    </form>

    <div class="card space-y-3 p-4">
      <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ $t('emailSettings.testTitle') }}</h2>
      <div class="flex flex-wrap items-end gap-2">
        <label class="block min-w-64 flex-1">
          <span class="label">{{ $t('emailSettings.testTo') }}</span>
          <input id="test-to" v-model="testTo" type="email" class="input" />
        </label>
        <button
          type="button"
          class="btn-ghost"
          data-test="send-test"
          :disabled="testBusy || !testTo.trim()"
          @click="sendTest"
        >
          {{ testBusy ? $t('emailSettings.testSending') : $t('emailSettings.testSend') }}
        </button>
      </div>
      <p
        v-if="testResult"
        data-test="test-result"
        role="status"
        class="text-sm"
        :class="testResult.ok ? 'text-teal-700 dark:text-teal-300' : 'error-text'"
      >
        {{ testResult.text }}
      </p>
    </div>

    <form
      id="notif-form"
      class="card space-y-4 p-4"
      @submit.prevent="saveNotif"
      @input="notifSaved = false"
      @change="notifSaved = false"
    >
      <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ $t('emailSettings.notifTitle') }}</h2>
      <p
        v-if="notifSaved"
        role="status"
        class="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800 dark:bg-teal-950 dark:text-teal-300"
      >
        {{ $t('emailSettings.notifSaved') }}
      </p>
      <div>
        <label class="flex items-center gap-2 text-sm">
          <input id="links-enabled" v-model="notif.linksEnabled" type="checkbox" />
          {{ $t('emailSettings.linksEnabled') }}
        </label>
        <span class="mt-1 block text-xs text-gray-500">{{ $t('emailSettings.linksHint') }}</span>
      </div>
      <div class="rounded-lg border border-gray-200 p-3 dark:border-dark-700">
        <p class="mb-2 text-xs text-gray-500">{{ $t('emailSettings.revokeHint') }}</p>
        <button
          v-if="!revokeAsk"
          type="button"
          class="btn-danger"
          data-test="revoke-links"
          :disabled="revokeBusy"
          @click="(revokeAsk = true), (revokeResult = null)"
        >
          {{ $t('emailSettings.revoke') }}
        </button>
        <div v-else role="alertdialog" class="space-y-2" data-test="revoke-ask">
          <p class="text-sm font-medium text-red-700 dark:text-red-300">
            {{ $t('emailSettings.revokeConfirm') }}
          </p>
          <div class="flex gap-2">
            <button
              type="button"
              class="btn-danger"
              data-test="revoke-confirm"
              :disabled="revokeBusy"
              @click="revokeLinks"
            >
              {{ $t('emailSettings.revokeConfirmBtn') }}
            </button>
            <button type="button" class="btn-ghost" data-test="revoke-cancel" @click="revokeAsk = false">
              {{ $t('common.cancel') }}
            </button>
          </div>
        </div>
        <p
          v-if="revokeResult"
          role="status"
          data-test="revoke-result"
          class="mt-2 text-sm"
          :class="revokeResult.ok ? 'text-teal-700 dark:text-teal-300' : 'error-text'"
        >
          {{ revokeResult.text }}
        </p>
      </div>
      <div>
        <label class="label" for="coalesce-seconds">{{ $t('emailSettings.coalesce') }}</label>
        <input id="coalesce-seconds" v-model.number="notif.coalesceSeconds" type="number" min="0" max="600" class="input" />
        <span class="mt-1 block text-xs text-gray-500">{{ $t('emailSettings.coalesceHint') }}</span>
      </div>
      <i18n-t keypath="emailSettings.siteMoved" tag="p" class="text-xs text-gray-500" data-test="site-moved">
        <template #link>
          <RouterLink to="/admin/settings/general" class="text-primary underline" data-test="general-link">
            {{ $t('emailSettings.generalLink') }}
          </RouterLink>
        </template>
      </i18n-t>
      <label class="block">
        <span class="label">{{ $t('emailSettings.defaultLocale') }}</span>
        <select id="default-locale" v-model="notif.defaultLocale" class="input">
          <option value="zh">{{ $t('emailSettings.localeZh') }}</option>
          <option value="en">{{ $t('emailSettings.localeEn') }}</option>
        </select>
      </label>
      <button class="btn-primary" data-test="save-notif" :disabled="notifBusy || !notifLoaded">
        {{ $t('common.save') }}
      </button>
    </form>
  </section>
</template>
