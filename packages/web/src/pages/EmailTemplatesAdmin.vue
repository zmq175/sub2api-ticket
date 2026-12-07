<script setup lang="ts">
import type { TemplateDto, TemplatePreviewDto, TemplatePut } from '@sub2api-ticket/shared'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '../api'
import { useErrorText } from '../format'

const { t, te } = useI18n()
const errorText = useErrorText()
const BASE = '/api/admin/email/templates'

const templates = ref<TemplateDto[]>([])
const selected = ref<{ kind: string; locale: string } | null>(null)
const subject = ref('')
const body = ref('')
const error = ref('')
const notice = ref('')
const busy = ref(false)
const preview = ref<TemplatePreviewDto | null>(null)

const current = computed(() =>
  templates.value.find(
    (x) => x.kind === selected.value?.kind && x.locale === selected.value?.locale,
  ),
)

function select(x: TemplateDto) {
  selected.value = { kind: x.kind, locale: x.locale }
  subject.value = x.subject
  body.value = x.body
  preview.value = null
  notice.value = ''
  error.value = ''
}

function replace(x: TemplateDto) {
  const i = templates.value.findIndex((y) => y.kind === x.kind && y.locale === x.locale)
  if (i >= 0) templates.value[i] = x
  select(x)
}

async function load() {
  error.value = ''
  try {
    templates.value = await api<TemplateDto[]>(BASE)
    const first = templates.value[0]
    if (first && !selected.value) select(first)
  } catch (e) {
    error.value = errorText(e)
  }
}

const path = (suffix = '') => `${BASE}/${selected.value?.kind}/${selected.value?.locale}${suffix}`
const payload = (): TemplatePut => ({ subject: subject.value, body: body.value })

async function run(fn: () => Promise<void>) {
  if (!selected.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await fn()
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

const save = () =>
  run(async () => {
    replace(await api<TemplateDto>(path(), { method: 'PUT', body: JSON.stringify(payload()) }))
    notice.value = t('emailTemplates.saved')
  })

const showPreview = () =>
  run(async () => {
    preview.value = await api<TemplatePreviewDto>(path('/preview'), {
      method: 'POST',
      body: JSON.stringify(payload()),
    })
  })

const reset = () => {
  if (!window.confirm(t('emailTemplates.resetConfirm'))) return
  return run(async () => {
    replace(await api<TemplateDto>(path(), { method: 'DELETE' }))
    notice.value = t('emailTemplates.resetDone')
  })
}

onMounted(load)

/** Localized description of a template variable ('' for names this page does not know). */
const describe = (v: string) =>
  te(`emailTemplates.vars.${v}`) ? t(`emailTemplates.vars.${v}`) : ''

/** Example for the `{{#if}}` hint (kept out of the template: mustache cannot contain `}}`). */
const SECTION_TAGS = { open: '{{#if reply.excerpt}}', close: '{{/if}}' }
</script>

<template>
  <section class="mx-auto max-w-5xl">
    <h1 class="mb-4 text-xl font-semibold">{{ $t('emailTemplates.title') }}</h1>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <p v-if="notice" role="status" class="mb-3 text-sm text-teal-700 dark:text-teal-300">{{ notice }}</p>
    <div class="grid gap-4 md:grid-cols-[14rem_1fr]">
      <ul class="card divide-y divide-gray-100 self-start text-sm dark:divide-gray-700">
        <li v-for="x in templates" :key="`${x.kind}/${x.locale}`">
          <button
            type="button"
            class="flex w-full items-center justify-between px-3 py-2 text-left hover:bg-gray-50 dark:hover:bg-gray-700"
            :class="current === x ? 'bg-primary/10 font-medium text-primary' : ''"
            :data-test="`tpl-${x.kind}-${x.locale}`"
            @click="select(x)"
          >
            <span>{{ $t(`emailTemplates.kind.${x.kind}`) }} · {{ $t(`emailTemplates.locale.${x.locale}`) }}</span>
            <span v-if="!x.isDefault" class="text-xs text-amber-700">●</span>
          </button>
        </li>
      </ul>
      <div v-if="current" class="card space-y-3 p-4">
        <p class="text-xs text-gray-500">
          {{ current.isDefault ? $t('emailTemplates.default') : $t('emailTemplates.custom') }}
        </p>
        <label class="block">
          <span class="label">{{ $t('emailTemplates.subject') }}</span>
          <input id="tpl-subject" v-model="subject" class="input" maxlength="300" />
        </label>
        <label class="block">
          <span class="label">{{ $t('emailTemplates.body') }}</span>
          <textarea id="tpl-body" v-model="body" rows="12" class="input font-mono text-xs" />
        </label>
        <div class="text-xs text-gray-500">
          <p>{{ $t('emailTemplates.variables') }}:</p>
          <ul class="mt-1 grid gap-x-4 gap-y-0.5 sm:grid-cols-2">
            <li v-for="v in current.variables" :key="v" data-test="variable-row">
              <code
                class="mr-1 rounded bg-gray-100 px-1 py-0.5 dark:bg-gray-700"
                data-test="variable"
              >{{ v }}</code>
              <span v-if="describe(v)">{{ describe(v) }}</span>
            </li>
          </ul>
          <p v-if="current.variables.includes('reply.excerpt')" class="mt-1" data-test="sections-hint">
            {{ $t('emailTemplates.sectionsHint', SECTION_TAGS) }}
          </p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="btn-primary" data-test="save-template" :disabled="busy" @click="save">
            {{ $t('emailTemplates.save') }}
          </button>
          <button type="button" class="btn-ghost" data-test="preview" :disabled="busy" @click="showPreview">
            {{ $t('emailTemplates.preview') }}
          </button>
          <button
            type="button"
            class="btn-danger ml-auto"
            data-test="reset"
            :disabled="busy || current.isDefault"
            @click="reset"
          >
            {{ $t('emailTemplates.reset') }}
          </button>
        </div>
        <div v-if="preview" class="space-y-2 border-t border-gray-100 pt-3 dark:border-gray-700">
          <p class="text-sm">
            <span class="text-gray-500">{{ $t('emailTemplates.previewSubject') }}:</span>
            <span data-test="preview-subject">{{ preview.subject }}</span>
          </p>
          <p class="label">{{ $t('emailTemplates.previewHtml') }}</p>
          <!-- Empty sandbox: no scripts, no same-origin access, even for hostile template content. -->
          <iframe
            sandbox=""
            :srcdoc="preview.html"
            class="h-80 w-full rounded-lg border border-gray-200 bg-white dark:border-gray-700"
            data-test="preview-frame"
            :title="$t('emailTemplates.previewHtml')"
          />
          <p class="label">{{ $t('emailTemplates.previewText') }}</p>
          <pre
            class="whitespace-pre-wrap rounded-lg bg-gray-50 p-3 text-xs dark:bg-gray-900"
            data-test="preview-text"
          >{{ preview.text }}</pre>
        </div>
      </div>
    </div>
  </section>
</template>
