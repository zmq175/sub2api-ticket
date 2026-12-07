<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '../api'
import { auth } from '../auth'
import { useErrorText } from '../format'
import { NOTIFICATION_PREF_KEYS, type TeamMemberDto } from '../types'

const { t } = useI18n()
const errorText = useErrorText()
const members = ref<TeamMemberDto[]>([])
const error = ref('')
const busy = ref(false)
const form = reactive({ who: '', role: 'agent' as 'agent' | 'admin' })

async function load() {
  try {
    members.value = await api<TeamMemberDto[]>('/api/admin/team')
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
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

function add() {
  const who = form.who.trim()
  if (!who) return
  const body = /^\d+$/.test(who)
    ? { sub2apiUserId: Number(who), role: form.role }
    : { email: who, role: form.role }
  run(async () => {
    await api('/api/admin/team', { method: 'POST', body: JSON.stringify(body) })
    form.who = ''
  })
}

const patch = (m: TeamMemberDto, body: Record<string, unknown>) =>
  run(() => api(`/api/admin/team/${m.id}`, { method: 'PATCH', body: JSON.stringify(body) }))

const remove = (m: TeamMemberDto) => {
  if (!window.confirm(t('team.removeConfirm'))) return
  run(() => api(`/api/admin/team/${m.id}`, { method: 'DELETE' }))
}

/** The server refuses to demote, disable or remove yourself (CANNOT_MODIFY_SELF). */
const isSelf = (m: TeamMemberDto) => !!auth.user && m.userId === auth.user.id
const prefsOn = (m: TeamMemberDto) => NOTIFICATION_PREF_KEYS.filter((k) => m.notificationPrefs?.[k])

onMounted(load)
</script>

<template>
  <section class="mx-auto max-w-4xl">
    <h1 class="mb-4 text-xl font-semibold">{{ $t('team.title') }}</h1>
    <p v-if="error" class="error-text mb-3">{{ error }}</p>
    <form class="card mb-4 flex flex-wrap items-end gap-3 p-4" @submit.prevent="add">
      <label class="block min-w-64 flex-1">
        <span class="label">{{ $t('team.emailOrId') }}</span>
        <input v-model="form.who" class="input" required />
        <span class="mt-1 block text-xs text-gray-500">{{ $t('team.emailOrIdHint') }}</span>
      </label>
      <label class="block">
        <span class="label">{{ $t('team.role') }}</span>
        <select v-model="form.role" class="input">
          <option value="agent">{{ $t('role.agent') }}</option>
          <option value="admin">{{ $t('role.admin') }}</option>
        </select>
      </label>
      <button class="btn-primary" :disabled="busy">{{ $t('common.add') }}</button>
    </form>
    <div class="card overflow-x-auto">
      <table class="w-full text-left text-sm">
        <tbody>
          <tr
            v-for="m in members"
            :key="m.id"
            :data-test="`member-${m.id}`"
            class="border-b border-gray-100 last:border-0 dark:border-gray-700/50"
          >
            <td class="px-4 py-2">
              <div class="font-medium">
                {{ m.username ?? m.email ?? m.sub2apiUserId }}
                <span v-if="isSelf(m)" class="ml-1 text-xs font-normal text-gray-500">({{ $t('team.you') }})</span>
              </div>
              <div class="text-xs text-gray-500">
                {{ m.email }}<template v-if="m.sub2apiUserId"> · ID {{ m.sub2apiUserId }}</template>
              </div>
              <div
                v-if="m.notificationPrefs"
                class="mt-1 flex flex-wrap gap-1"
                :data-test="`prefs-${m.id}`"
              >
                <span
                  v-for="k in prefsOn(m)"
                  :key="k"
                  class="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600 dark:bg-gray-700 dark:text-gray-300"
                >
                  {{ $t(`team.prefs.${k}`) }}
                </span>
                <span v-if="!prefsOn(m).length" class="text-xs text-gray-400">{{ $t('team.prefsNone') }}</span>
              </div>
            </td>
            <td class="px-4 py-2">
              <span
                v-if="m.pending"
                class="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300"
              >
                {{ $t('team.pending') }}
              </span>
            </td>
            <td class="px-4 py-2">
              <select
                class="input w-auto"
                :value="m.role"
                :disabled="busy || isSelf(m)"
                :title="isSelf(m) ? $t('team.selfHint') : undefined"
                @change="patch(m, { role: ($event.target as HTMLSelectElement).value })"
              >
                <option value="agent">{{ $t('role.agent') }}</option>
                <option value="admin">{{ $t('role.admin') }}</option>
              </select>
            </td>
            <td class="px-4 py-2 text-gray-500">
              {{ m.active ? $t('team.active') : $t('team.disabled') }}
            </td>
            <td class="space-x-2 whitespace-nowrap px-4 py-2 text-right">
              <button
                class="btn-ghost"
                data-test="toggle-active"
                :disabled="busy || isSelf(m)"
                :title="isSelf(m) ? $t('team.selfHint') : undefined"
                @click="patch(m, { active: !m.active })"
              >
                {{ m.active ? $t('team.disable') : $t('team.enable') }}
              </button>
              <button
                class="btn-danger"
                data-test="remove-member"
                :disabled="busy || isSelf(m)"
                :title="isSelf(m) ? $t('team.selfHint') : undefined"
                @click="remove(m)"
              >
                {{ $t('team.remove') }}
              </button>
            </td>
          </tr>
          <tr v-if="!members.length">
            <td class="px-4 py-8 text-center text-gray-500">{{ $t('common.empty') }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
