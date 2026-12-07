<script setup lang="ts">
import { type AttachmentConfig, PRIORITIES } from '@sub2api-ticket/shared'
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { api } from '../api'
import { getAttachmentConfig } from '../attachments'
import { auth } from '../auth'
import { categories, loadCategories } from '../categories'
// biome-ignore lint/style/useImportType: also used as a component in the template
import AttachmentComposer from '../components/AttachmentComposer.vue'
import Icon from '../components/Icon.vue'
import MarkdownEditor from '../components/MarkdownEditor.vue'
import PageHeader from '../components/PageHeader.vue'
// biome-ignore lint/style/useImportType: also used as a component in the template
import TurnstileWidget from '../components/TurnstileWidget.vue'
import { useErrorText } from '../format'
import { loadPublicSite, usePublicSite } from '../site'
import type { TicketDto } from '../types'
import { ui } from '../ui'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()
const errorText = useErrorText()
const site = usePublicSite()

/** `?from=N` (from a closed ticket's "new ticket referencing it"): start the body with a reference. */
function referenceText(): string {
  const from = route.query.from
  return typeof from === 'string' && /^[1-9]\d{0,9}$/.test(from)
    ? `${t('newTicket.fromRef', { n: Number(from) })}\n\n`
    : ''
}

const form = reactive({
  categoryId: '',
  priority: 'normal',
  subject: '',
  body: referenceText(),
  apiKeyName: '',
  group: '',
  model: '',
  requestId: '',
  occurredAt: '',
})
// The server counts code points (an emoji is 1), unlike the input's UTF-16 `maxlength`.
const SUBJECT_MAX = 200
const subjectLength = computed(() => [...form.subject.trim()].length)
const subjectTooLong = computed(() => subjectLength.value > SUBJECT_MAX)
const showRelated = ref(false)
const busy = ref(false)
const error = ref('')
/** True once the category list has loaded and is empty: nothing can be filed yet. */
const noCategories = ref(false)
const attachmentConfig = ref<AttachmentConfig | null>(null)
const attachmentIds = ref<string[]>([])
const uploading = ref(false)
const composer = ref<InstanceType<typeof AttachmentComposer> | null>(null)
/** Turnstile is on when the public site info carries a site key. */
const turnstileKey = computed(() => site.value?.turnstileSiteKey || '')
const turnstileToken = ref('')
const turnstile = ref<InstanceType<typeof TurnstileWidget> | null>(null)
/**
 * Whether Turnstile is on is only known once the site info has arrived (a failed fetch counts as
 * arrived: the server then answers TURNSTILE_FAILED if a token was needed).
 */
const siteSettled = ref(!!site.value)
loadPublicSite().then(() => {
  siteSettled.value = true
})
const waitingForTurnstile = computed(
  () => !siteSettled.value || (!!turnstileKey.value && !turnstileToken.value),
)

onMounted(async () => {
  // Attachments are optional: without a config the form simply has no composer.
  getAttachmentConfig().then(
    (c) => {
      attachmentConfig.value = c
    },
    () => {},
  )
  try {
    await loadCategories()
    form.categoryId ||= categories.value[0]?.id ?? ''
    noCategories.value = categories.value.length === 0
  } catch (e) {
    error.value = errorText(e)
  }
})

function buildContext() {
  const ctx: Record<string, string | number> = {}
  for (const k of ['apiKeyName', 'group', 'model', 'requestId'] as const) {
    const v = form[k].trim()
    if (v) ctx[k] = v
  }
  const at = form.occurredAt ? new Date(form.occurredAt).getTime() : Number.NaN
  if (!Number.isNaN(at)) ctx.occurredAt = at
  return Object.keys(ctx).length ? ctx : undefined
}

async function submit() {
  if (subjectTooLong.value || waitingForTurnstile.value) return
  busy.value = true
  error.value = ''
  try {
    const created = await api<TicketDto>('/api/tickets', {
      method: 'POST',
      body: JSON.stringify({
        subject: form.subject.trim(),
        categoryId: form.categoryId,
        priority: form.priority,
        body: form.body,
        attachmentIds: attachmentIds.value,
        context: buildContext(),
        ...(turnstileKey.value ? { turnstileToken: turnstileToken.value } : {}),
      }),
    })
    router.push(`/t/${created.number}`)
  } catch (e) {
    error.value = errorText(e)
    // The token is spent (or was refused): solve a fresh challenge before the next try.
    turnstile.value?.reset()
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="max-w-3xl">
    <RouterLink to="/" class="btn-quiet -ml-3 mb-3 text-sm" data-test="back">
      <Icon name="back" />
      {{ $t('detail.back') }}
    </RouterLink>
    <PageHeader :title="$t('newTicket.title')" :description="$t('newTicket.description')" />
    <div v-if="noCategories" class="card space-y-3 p-5 text-center" data-test="no-categories">
      <p>{{ $t('newTicket.noCategories') }}</p>
      <RouterLink v-if="auth.role === 'admin'" to="/admin/categories" class="btn-primary">
        {{ $t('newTicket.manageCategories') }}
      </RouterLink>
    </div>
    <form v-else class="card space-y-5 p-5 sm:p-6" @submit.prevent="submit">
      <p v-if="error" class="error-text">{{ error }}</p>
      <div class="grid gap-4 sm:grid-cols-2">
        <label class="block">
          <span class="label">{{ $t('newTicket.category') }}</span>
          <select v-model="form.categoryId" class="input" required>
            <option value="" disabled>{{ $t('newTicket.categoryPlaceholder') }}</option>
            <option v-for="c in categories" :key="c.id" :value="c.id">
              {{ ui.locale === 'zh-CN' ? c.nameZh : c.nameEn }}
            </option>
          </select>
        </label>
        <label class="block">
          <span class="label">{{ $t('newTicket.priority') }}</span>
          <select v-model="form.priority" class="input">
            <option v-for="p in PRIORITIES" :key="p" :value="p">{{ $t(`priority.${p}`) }}</option>
          </select>
        </label>
      </div>
      <label class="block">
        <span class="label">{{ $t('newTicket.subject') }}</span>
        <input v-model="form.subject" class="input" required data-test="subject" />
        <span
          class="mt-1 block text-right text-xs"
          :class="subjectTooLong ? 'text-red-600' : 'text-gray-500'"
          data-test="subject-count"
          >{{ subjectLength }}/{{ SUBJECT_MAX }}</span
        >
      </label>
      <div>
        <span class="label">{{ $t('newTicket.body') }}</span>
        <div @paste="composer?.onPaste($event)">
          <MarkdownEditor v-model="form.body" required :maxlength="20000" :rows="10" />
        </div>
        <AttachmentComposer
          v-if="attachmentConfig"
          ref="composer"
          v-model="attachmentIds"
          class="mt-2"
          :config="attachmentConfig"
          @busy="uploading = $event"
        />
      </div>
      <div>
        <button
          type="button"
          class="inline-flex items-center gap-1 text-sm font-medium text-primary-ink dark:text-primary-ink-dark"
          :aria-expanded="showRelated"
          @click="showRelated = !showRelated"
        >
          <Icon
            name="chevronRight"
            class="transition-transform duration-200"
            :class="showRelated ? 'rotate-90' : ''"
          />
          {{ $t('newTicket.related') }}
          <span class="font-normal text-gray-500">{{ $t('common.optional') }}</span>
        </button>
        <div v-if="showRelated" class="mt-3 space-y-3">
          <p class="text-xs text-gray-500">{{ $t('newTicket.relatedHint') }}</p>
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="block">
              <span class="label">{{ $t('newTicket.apiKeyName') }}</span>
              <input v-model="form.apiKeyName" class="input" maxlength="200" />
            </label>
            <label class="block">
              <span class="label">{{ $t('newTicket.group') }}</span>
              <input v-model="form.group" class="input" maxlength="200" />
            </label>
            <label class="block">
              <span class="label">{{ $t('newTicket.model') }}</span>
              <input v-model="form.model" class="input" maxlength="200" />
            </label>
            <label class="block">
              <span class="label">{{ $t('newTicket.requestId') }}</span>
              <input v-model="form.requestId" class="input" maxlength="200" />
            </label>
            <label class="block">
              <span class="label">{{ $t('newTicket.occurredAt') }}</span>
              <input v-model="form.occurredAt" type="datetime-local" class="input" />
            </label>
          </div>
        </div>
      </div>
      <TurnstileWidget
        v-if="turnstileKey"
        ref="turnstile"
        v-model:token="turnstileToken"
        :site-key="turnstileKey"
      />
      <div class="flex justify-end gap-2 border-t border-gray-100 pt-5 dark:border-dark-700/60">
        <RouterLink to="/" class="btn-secondary">{{ $t('common.cancel') }}</RouterLink>
        <button
          class="btn-primary"
          :disabled="
            busy ||
            uploading ||
            !form.body.trim() ||
            !form.subject.trim() ||
            subjectTooLong ||
            waitingForTurnstile
          "
        >
          {{ busy ? $t('newTicket.submitting') : $t('newTicket.submit') }}
        </button>
      </div>
    </form>
  </section>
</template>
