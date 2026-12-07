<script setup lang="ts">
import type { StaffPrefsDto } from '@sub2api-ticket/shared'
import { onMounted, reactive, ref } from 'vue'
import { api } from '../api'
import { useErrorText } from '../format'

const errorText = useErrorText()
/** P4 adds `replies` (tickets the staff member filed) and `slaWarning`; both default to on. */
type Prefs = StaffPrefsDto & { replies: boolean; slaWarning: boolean }
const KEYS = ['newTicket', 'assigned', 'userReply', 'replies', 'slaWarning'] as const
const prefs = reactive<Prefs>({
  newTicket: true,
  assigned: true,
  userReply: true,
  replies: true,
  slaWarning: true,
})
const loaded = ref(false)
const busy = ref(false)
const error = ref('')
const saved = ref(false)

async function load() {
  error.value = ''
  try {
    Object.assign(prefs, await api<Partial<Prefs>>('/api/me/notifications'))
    loaded.value = true
  } catch (e) {
    error.value = errorText(e)
  }
}

async function toggle(key: (typeof KEYS)[number], value: boolean) {
  const previous = prefs[key]
  prefs[key] = value
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    Object.assign(
      prefs,
      await api<Partial<Prefs>>('/api/me/notifications', {
        method: 'PUT',
        body: JSON.stringify({ ...prefs }),
      }),
    )
    saved.value = true
  } catch (e) {
    prefs[key] = previous
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

onMounted(load)
</script>

<template>
  <section class="mx-auto max-w-xl">
    <h1 class="mb-1 text-xl font-semibold">{{ $t('notifPrefs.title') }}</h1>
    <p class="mb-4 text-sm text-gray-500">{{ $t('notifPrefs.hint') }}</p>
    <p v-if="error" class="error-text mb-3">
      {{ error }}
      <button v-if="!loaded" type="button" class="btn-ghost ml-2" @click="load">
        {{ $t('common.retry') }}
      </button>
    </p>
    <p v-if="saved" role="status" class="mb-3 text-sm text-teal-700 dark:text-teal-300">
      {{ $t('notifPrefs.saved') }}
    </p>
    <div class="card space-y-3 p-4">
      <label v-for="k in KEYS" :key="k" class="flex items-center gap-2 text-sm">
        <input
          :id="`pref-${k}`"
          type="checkbox"
          :checked="prefs[k]"
          :disabled="busy || !loaded"
          @change="toggle(k, ($event.target as HTMLInputElement).checked)"
        />
        {{ $t(`notifPrefs.${k}`) }}
      </label>
    </div>
  </section>
</template>
