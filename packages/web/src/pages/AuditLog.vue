<script setup lang="ts">
import type { AuditDto } from '@sub2api-ticket/shared'
import { onMounted, reactive, ref, watch } from 'vue'
import { api, downloadFile } from '../api'
import Pager from '../components/Pager.vue'
import { fmtTime, useErrorText } from '../format'
import type { Paged, TeamMemberDto } from '../types'

const PAGE_SIZE = 20
const errorText = useErrorText()

type Filters = { action: string; actorId: string; targetType: string; from: string; to: string }
const blank = (): Filters => ({ action: '', actorId: '', targetType: '', from: '', to: '' })
/** What the inputs show, and what the list and the export currently use. */
const filters = reactive(blank())
let applied: Filters = blank()

const items = ref<AuditDto[]>([])
const total = ref(0)
const page = ref(1)
const error = ref('')
const loading = ref(false)
const exporting = ref(false)
const actors = ref<{ id: string; name: string }[]>([])

/** Midnight (local time) of a `YYYY-MM-DD` date input, `days` days later. */
function localDay(date: string, days = 0): number {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + days).getTime()
}

/** Filter query shared by the list and the CSV export; `to` includes the whole day. */
function filterQuery(f: Filters): URLSearchParams {
  const q = new URLSearchParams()
  if (f.action.trim()) q.set('action', f.action.trim())
  if (f.actorId) q.set('actorId', f.actorId)
  if (f.targetType.trim()) q.set('targetType', f.targetType.trim())
  if (f.from) q.set('from', String(localDay(f.from)))
  if (f.to) q.set('to', String(localDay(f.to, 1) - 1))
  return q
}

async function load() {
  loading.value = true
  error.value = ''
  const q = filterQuery(applied)
  q.set('page', String(page.value))
  q.set('pageSize', String(PAGE_SIZE))
  try {
    const r = await api<Paged<AuditDto>>(`/api/admin/audit?${q}`)
    items.value = r.items
    total.value = r.total
  } catch (e) {
    error.value = errorText(e)
  } finally {
    loading.value = false
  }
}

function apply() {
  applied = { ...filters }
  if (page.value === 1) load()
  else page.value = 1
}

function reset() {
  Object.assign(filters, blank())
  apply()
}

async function exportCsv() {
  exporting.value = true
  error.value = ''
  try {
    const q = filterQuery(applied).toString()
    await downloadFile(`/api/admin/audit.csv${q ? `?${q}` : ''}`, 'audit.csv')
  } catch (e) {
    error.value = errorText(e)
  } finally {
    exporting.value = false
  }
}

function dataText(data: unknown): string {
  if (data == null) return ''
  const s = typeof data === 'string' ? data : JSON.stringify(data)
  return s.length > 200 ? `${s.slice(0, 200)}…` : s
}

watch(page, load)
onMounted(() => {
  load()
  api<TeamMemberDto[]>('/api/admin/team').then(
    (list) => {
      actors.value = list
        .filter((m) => m.userId)
        .map((m) => ({ id: m.userId as string, name: m.username ?? m.email ?? m.userId ?? '' }))
    },
    () => {},
  )
})
</script>

<template>
  <section>
    <div class="mb-4 flex items-center justify-between gap-2">
      <h1 class="text-xl font-semibold">{{ $t('audit.title') }}</h1>
      <button
        type="button"
        class="btn-ghost"
        data-test="audit-export"
        :disabled="exporting"
        @click="exportCsv"
      >
        {{ $t('audit.export') }}
      </button>
    </div>
    <form id="audit-filters" class="card mb-4 flex flex-wrap items-end gap-3 p-4" @submit.prevent="apply">
      <label class="block">
        <span class="label">{{ $t('audit.action') }}</span>
        <input id="audit-action" v-model="filters.action" class="input w-48" placeholder="ticket.update" />
      </label>
      <label class="block">
        <span class="label">{{ $t('audit.actor') }}</span>
        <select id="audit-actor" v-model="filters.actorId" class="input w-48">
          <option value="">{{ $t('audit.anyActor') }}</option>
          <option v-for="a in actors" :key="a.id" :value="a.id">{{ a.name }}</option>
        </select>
      </label>
      <label class="block">
        <span class="label">{{ $t('audit.targetType') }}</span>
        <input id="audit-target-type" v-model="filters.targetType" class="input w-36" placeholder="ticket" />
      </label>
      <label class="block">
        <span class="label">{{ $t('audit.from') }}</span>
        <input id="audit-from" v-model="filters.from" type="date" class="input" />
      </label>
      <label class="block">
        <span class="label">{{ $t('audit.to') }}</span>
        <input id="audit-to" v-model="filters.to" type="date" class="input" />
      </label>
      <div class="flex gap-2">
        <button class="btn-primary" data-test="audit-apply">{{ $t('audit.apply') }}</button>
        <button type="button" class="btn-ghost" data-test="audit-reset" @click="reset">
          {{ $t('audit.reset') }}
        </button>
      </div>
    </form>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <div class="card overflow-x-auto">
      <table class="w-full text-left text-sm">
        <thead class="border-b border-gray-200 text-xs text-gray-500 dark:border-gray-700">
          <tr>
            <th class="px-4 py-2 font-medium">{{ $t('audit.time') }}</th>
            <th class="px-4 py-2 font-medium">{{ $t('audit.actor') }}</th>
            <th class="px-4 py-2 font-medium">{{ $t('audit.action') }}</th>
            <th class="px-4 py-2 font-medium">{{ $t('audit.target') }}</th>
            <th class="px-4 py-2 font-medium">{{ $t('audit.data') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="a in items"
            :key="a.id"
            data-test="audit-row"
            class="border-b border-gray-100 align-top last:border-0 dark:border-gray-700/50"
          >
            <td class="whitespace-nowrap px-4 py-2 text-gray-500">{{ fmtTime(a.createdAt) }}</td>
            <td class="px-4 py-2">{{ a.actor?.name ?? $t('audit.system') }}</td>
            <td class="px-4 py-2 font-mono text-xs">{{ a.action }}</td>
            <td class="px-4 py-2 text-xs">
              <span class="text-gray-500">{{ a.targetType }}</span>
              <span class="ml-1 font-mono">{{ a.targetId }}</span>
            </td>
            <td class="max-w-md break-all px-4 py-2 font-mono text-xs text-gray-600 dark:text-gray-300">
              {{ dataText(a.data) }}
            </td>
          </tr>
          <tr v-if="!items.length && !loading">
            <td colspan="5" class="px-4 py-8 text-center text-gray-500">{{ $t('common.empty') }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <Pager v-model:page="page" :page-size="PAGE_SIZE" :total="total" />
  </section>
</template>
