<script setup lang="ts">
import type { CannedBody, CannedReplyDto } from '@sub2api-ticket/shared'
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '../api'
import { auth } from '../auth'
import { CANNED_VARIABLES } from '../canned'
import { useErrorText } from '../format'

const BASE = '/api/agent/canned'
const TITLE_MAX = 100
const BODY_MAX = 5000

const { t } = useI18n()
const errorText = useErrorText()
const items = ref<CannedReplyDto[]>([])
const loaded = ref(false)
const error = ref('')
const notice = ref('')
const busy = ref(false)
/** null: creating a new reply. */
const editingId = ref<string | null>(null)
const form = reactive({ title: '', body: '', shared: false })

const isAdmin = computed(() => auth.role === 'admin')
/** Shared replies belong to the admins; personal ones to their owner. */
const canEdit = (c: CannedReplyDto) => (c.shared ? isAdmin.value : c.ownerId === auth.user?.id)
const personal = computed(() => items.value.filter((c) => !c.shared))
const shared = computed(() => items.value.filter((c) => c.shared))
const sections = computed(() => [
  { key: 'personal', title: t('canned.personal'), list: personal.value },
  { key: 'shared', title: t('canned.shared'), list: shared.value },
])
/** `{{name}}` written out in script: mustache in the template cannot contain `}}`. */
const variableTags = CANNED_VARIABLES.map((v) => `{{${v}}}`)

async function load() {
  error.value = ''
  try {
    items.value = (await api<{ items: CannedReplyDto[] }>(BASE)).items
    loaded.value = true
  } catch (e) {
    error.value = errorText(e)
  }
}

function startEdit(c: CannedReplyDto) {
  editingId.value = c.id
  Object.assign(form, { title: c.title, body: c.body, shared: c.shared })
  notice.value = ''
  error.value = ''
}

function resetForm() {
  editingId.value = null
  Object.assign(form, { title: '', body: '', shared: false })
}

async function save() {
  const body: CannedBody = {
    title: form.title.trim(),
    body: form.body,
    shared: isAdmin.value
      ? form.shared
      : (items.value.find((c) => c.id === editingId.value)?.shared ?? false),
  }
  if (!body.title || !body.body.trim()) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    if (editingId.value) {
      const id = editingId.value
      const saved = await api<CannedReplyDto>(`${BASE}/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      })
      items.value = items.value.map((c) => (c.id === id ? saved : c))
    } else {
      const saved = await api<CannedReplyDto>(BASE, { method: 'POST', body: JSON.stringify(body) })
      items.value = [...items.value, saved]
    }
    notice.value = t('canned.saved')
    resetForm()
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

async function remove(c: CannedReplyDto) {
  if (!window.confirm(t('canned.deleteConfirm', { title: c.title }))) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await api(`${BASE}/${c.id}`, { method: 'DELETE' })
    items.value = items.value.filter((x) => x.id !== c.id)
    if (editingId.value === c.id) resetForm()
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

onMounted(load)
</script>

<template>
  <section class="max-w-4xl">
    <h1 class="page-title mb-1">{{ $t('canned.title') }}</h1>
    <p class="mb-4 text-sm text-gray-500">{{ $t('canned.hint') }}</p>
    <p v-if="error" class="error-text mb-3">
      {{ error }}
      <button v-if="!loaded" type="button" class="btn-ghost ml-2" @click="load">{{ $t('common.retry') }}</button>
    </p>
    <p v-if="notice" role="status" class="mb-3 text-sm text-green-700 dark:text-green-300">{{ notice }}</p>
    <div class="grid gap-4 md:grid-cols-[1fr_20rem]">
      <div class="space-y-4">
        <div v-for="s in sections" :key="s.key" class="card p-4">
          <h2 class="mb-2 text-sm font-semibold">{{ s.title }}</h2>
          <p v-if="!s.list.length" class="text-sm text-gray-500">{{ $t('common.empty') }}</p>
          <ul v-else class="divide-y divide-gray-100 dark:divide-dark-700">
            <li v-for="c in s.list" :key="c.id" class="flex items-start gap-2 py-2" data-test="canned-row">
              <div class="min-w-0 flex-1">
                <p class="font-medium">{{ c.title }}</p>
                <p class="line-clamp-2 whitespace-pre-wrap text-xs text-gray-500">{{ c.body }}</p>
              </div>
              <template v-if="canEdit(c)">
                <button type="button" class="btn-ghost" :disabled="busy" data-test="canned-edit" @click="startEdit(c)">
                  {{ $t('common.edit') }}
                </button>
                <button type="button" class="btn-danger" :disabled="busy" data-test="canned-delete" @click="remove(c)">
                  {{ $t('common.delete') }}
                </button>
              </template>
            </li>
          </ul>
        </div>
      </div>
      <form class="card space-y-3 self-start p-4" data-test="canned-save" @submit.prevent="save">
        <h2 class="text-base font-semibold text-gray-900 dark:text-white">{{ editingId ? $t('canned.editTitle') : $t('canned.newTitle') }}</h2>
        <label class="block">
          <span class="label">{{ $t('canned.fieldTitle') }}</span>
          <input v-model="form.title" class="input" required :maxlength="TITLE_MAX" data-test="canned-title" />
        </label>
        <label class="block">
          <span class="label">{{ $t('canned.fieldBody') }}</span>
          <textarea v-model="form.body" class="input font-mono" rows="8" required :maxlength="BODY_MAX" data-test="canned-body" />
        </label>
        <p class="text-xs text-gray-500">
          {{ $t('canned.variablesHint') }}
          <code v-for="v in variableTags" :key="v" class="mr-1 rounded bg-gray-100 px-1 dark:bg-dark-700">{{ v }}</code>
        </p>
        <label v-if="isAdmin" class="flex items-center gap-2 text-sm">
          <input v-model="form.shared" type="checkbox" data-test="canned-shared" />
          {{ $t('canned.sharedToggle') }}
        </label>
        <div class="flex justify-end gap-2">
          <button v-if="editingId" type="button" class="btn-ghost" @click="resetForm">{{ $t('common.cancel') }}</button>
          <button class="btn-primary" :disabled="busy || !form.title.trim() || !form.body.trim()">
            {{ $t('common.save') }}
          </button>
        </div>
      </form>
    </div>
  </section>
</template>
