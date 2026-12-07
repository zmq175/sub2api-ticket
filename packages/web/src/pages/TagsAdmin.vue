<script setup lang="ts">
import { MAX_TAG_LENGTH, type TagDto } from '@sub2api-ticket/shared'
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '../api'
import { useErrorText } from '../format'

/** Listing is the agent endpoint; renaming and deleting are admin-only (Task 5 "标签管理"). */
const LIST_URL = '/api/agent/tags'
const ADMIN_URL = '/api/admin/tags'

const { t } = useI18n()
const errorText = useErrorText()
const tags = ref<TagDto[]>([])
const error = ref('')
const busy = ref(false)
const editing = ref<{ id: string; name: string } | null>(null)

async function load() {
  try {
    tags.value = (await api<{ items: TagDto[] }>(LIST_URL)).items
  } catch (e) {
    error.value = errorText(e)
  }
}

async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
    return true
  } catch (e) {
    error.value = errorText(e)
    return false
  } finally {
    busy.value = false
  }
}

async function rename() {
  const e = editing.value
  if (!e) return
  const name = e.name.trim()
  if (!name || [...name].length > MAX_TAG_LENGTH) {
    error.value = t('errors.TAG_INVALID')
    return
  }
  const ok = await run(() =>
    api(`${ADMIN_URL}/${e.id}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
  )
  if (ok) editing.value = null
}

function remove(tag: TagDto) {
  if (!window.confirm(t('tagsAdmin.deleteConfirm', { name: tag.name }))) return
  run(() => api(`${ADMIN_URL}/${tag.id}`, { method: 'DELETE' }))
}

onMounted(load)
</script>

<template>
  <section class="mx-auto max-w-2xl">
    <h1 class="mb-2 text-xl font-semibold">{{ $t('tagsAdmin.title') }}</h1>
    <p class="mb-4 text-sm text-gray-500">{{ $t('tagsAdmin.hint') }}</p>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <div class="card overflow-x-auto">
      <table class="w-full text-left text-sm">
        <tbody>
          <tr
            v-for="tag in tags"
            :key="tag.id"
            :data-test="`tag-${tag.id}`"
            class="border-b border-gray-100 last:border-0 dark:border-gray-700/50"
          >
            <td class="px-4 py-2" :colspan="editing?.id === tag.id ? 2 : 1">
              <form
                v-if="editing?.id === tag.id"
                class="flex gap-2"
                @submit.prevent="rename"
              >
                <input
                  v-model="editing.name"
                  data-test="tag-name-input"
                  class="input"
                  :maxlength="MAX_TAG_LENGTH"
                  :aria-label="$t('common.rename')"
                />
                <button class="btn-primary" data-test="tag-save" :disabled="busy">
                  {{ $t('common.save') }}
                </button>
                <button type="button" class="btn-ghost" @click="editing = null">
                  {{ $t('common.cancel') }}
                </button>
              </form>
              <span v-else class="font-medium">{{ tag.name }}</span>
            </td>
            <td v-if="editing?.id !== tag.id" class="space-x-2 whitespace-nowrap px-4 py-2 text-right">
              <button
                class="btn-ghost"
                data-test="tag-rename"
                :disabled="busy"
                @click="editing = { id: tag.id, name: tag.name }"
              >
                {{ $t('common.rename') }}
              </button>
              <button class="btn-danger" data-test="tag-delete" :disabled="busy" @click="remove(tag)">
                {{ $t('common.delete') }}
              </button>
            </td>
          </tr>
          <tr v-if="!tags.length">
            <td class="px-4 py-8 text-center text-gray-500">{{ $t('tagsAdmin.empty') }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
