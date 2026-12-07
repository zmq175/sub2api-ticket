<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { api } from '../api'
import { loadCategories } from '../categories'
import { useErrorText } from '../format'
import type { AssigneeDto, CategoryDto } from '../types'

const errorText = useErrorText()
const list = ref<CategoryDto[]>([])
const error = ref('')
const busy = ref(false)
const editingId = ref<string | null>(null)
const blank = () => ({
  nameZh: '',
  nameEn: '',
  descriptionZh: '',
  descriptionEn: '',
  sort: 0,
  active: true,
  defaultAssigneeId: '',
})
const form = reactive(blank())

const assignees = ref<AssigneeDto[]>([])

async function load() {
  try {
    list.value = await api<CategoryDto[]>('/api/admin/categories')
  } catch (e) {
    error.value = errorText(e)
  }
}

/** Default assignees are agents and admins (the server checks they are active: INVALID_ASSIGNEE). */
function loadAssignees() {
  api<AssigneeDto[]>('/api/agent/assignees').then(
    (a) => {
      assignees.value = a
    },
    () => {},
  )
}

const assigneeName = (id: string | null | undefined) =>
  id ? (assignees.value.find((a) => a.id === id)?.username ?? '—') : ''

async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
    loadCategories(true).catch(() => {})
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

function edit(c: CategoryDto) {
  editingId.value = c.id
  Object.assign(form, {
    nameZh: c.nameZh,
    nameEn: c.nameEn,
    descriptionZh: c.descriptionZh ?? '',
    descriptionEn: c.descriptionEn ?? '',
    sort: c.sort,
    active: c.active,
    defaultAssigneeId: c.defaultAssigneeId ?? '',
  })
}

function reset() {
  editingId.value = null
  Object.assign(form, blank())
}

/** A cleared number input yields '' (or NaN); the API expects an integer, so fall back to 0. */
const sortValue = () =>
  Number.isInteger(Number(form.sort)) && `${form.sort}` !== '' ? Number(form.sort) : 0

function save() {
  const body = JSON.stringify({
    ...form,
    sort: sortValue(),
    descriptionZh: form.descriptionZh || undefined,
    descriptionEn: form.descriptionEn || undefined,
    defaultAssigneeId: form.defaultAssigneeId || null,
  })
  const id = editingId.value
  run(async () => {
    await api(id ? `/api/admin/categories/${id}` : '/api/admin/categories', {
      method: id ? 'PATCH' : 'POST',
      body,
    })
    reset()
  })
}

const toggle = (c: CategoryDto) =>
  run(() =>
    api(`/api/admin/categories/${c.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ active: !c.active }),
    }),
  )

onMounted(() => {
  load()
  loadAssignees()
})
</script>

<template>
  <section class="mx-auto max-w-4xl">
    <h1 class="mb-4 text-xl font-semibold">{{ $t('categories.title') }}</h1>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <form class="card mb-4 grid gap-3 p-4 sm:grid-cols-2" @submit.prevent="save">
      <label class="block">
        <span class="label">{{ $t('categories.nameZh') }}</span>
        <input v-model="form.nameZh" class="input" required maxlength="50" />
      </label>
      <label class="block">
        <span class="label">{{ $t('categories.nameEn') }}</span>
        <input v-model="form.nameEn" class="input" required maxlength="50" />
      </label>
      <label class="block">
        <span class="label">{{ $t('categories.descriptionZh') }}</span>
        <input v-model="form.descriptionZh" class="input" maxlength="500" />
      </label>
      <label class="block">
        <span class="label">{{ $t('categories.descriptionEn') }}</span>
        <input v-model="form.descriptionEn" class="input" maxlength="500" />
      </label>
      <label class="block">
        <span class="label">{{ $t('categories.sort') }}</span>
        <input
          v-model.number="form.sort"
          type="number"
          step="1"
          min="-2147483648"
          max="2147483647"
          class="input"
          @blur="form.sort = sortValue()"
        />
      </label>
      <label class="block">
        <span class="label">{{ $t('categories.defaultAssignee') }}</span>
        <select id="cat-default-assignee" v-model="form.defaultAssigneeId" class="input">
          <option value="">{{ $t('categories.noDefaultAssignee') }}</option>
          <option v-for="a in assignees" :key="a.id" :value="a.id">{{ a.username }}</option>
        </select>
        <span class="mt-1 block text-xs text-gray-500">{{ $t('categories.defaultAssigneeHint') }}</span>
      </label>
      <label class="flex items-center gap-2 self-end pb-1.5 text-sm">
        <input v-model="form.active" type="checkbox" />
        {{ $t('categories.active') }}
      </label>
      <div class="flex justify-end gap-2 sm:col-span-2">
        <button v-if="editingId" type="button" class="btn-ghost" @click="reset">
          {{ $t('common.cancel') }}
        </button>
        <button class="btn-primary" :disabled="busy">
          {{ editingId ? $t('common.save') : $t('categories.newCategory') }}
        </button>
      </div>
    </form>
    <div class="card overflow-x-auto">
      <table class="w-full text-left text-sm">
        <tbody>
          <tr
            v-for="c in list"
            :key="c.id"
            class="border-b border-gray-100 last:border-0 dark:border-gray-700/50"
            :class="c.active ? '' : 'opacity-60'"
          >
            <td class="px-4 py-2 text-gray-500">{{ c.sort }}</td>
            <td class="px-4 py-2">
              <div class="font-medium">{{ c.nameZh }} / {{ c.nameEn }}</div>
              <div class="text-xs text-gray-500">{{ c.descriptionZh }} {{ c.descriptionEn }}</div>
            </td>
            <td class="px-4 py-2 text-gray-500">
              <template v-if="c.defaultAssigneeId">
                {{ $t('categories.defaultAssignee') }}: {{ assigneeName(c.defaultAssigneeId) }}
              </template>
            </td>
            <td class="px-4 py-2 text-gray-500">
              {{ c.active ? $t('categories.active') : $t('categories.inactive') }}
            </td>
            <td class="space-x-2 whitespace-nowrap px-4 py-2 text-right">
              <button class="btn-ghost" @click="edit(c)">{{ $t('common.edit') }}</button>
              <button class="btn-ghost" :disabled="busy" @click="toggle(c)">
                {{ c.active ? $t('categories.deactivate') : $t('categories.activate') }}
              </button>
            </td>
          </tr>
          <tr v-if="!list.length">
            <td class="px-4 py-8 text-center text-gray-500">{{ $t('common.empty') }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
