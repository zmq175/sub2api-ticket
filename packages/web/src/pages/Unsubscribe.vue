<script setup lang="ts">
import type { UnsubscribeDto } from '@sub2api-ticket/shared'
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import { api } from '../api'
import { useErrorText } from '../format'
import { usePublicSite } from '../site'
import { UNSUBSCRIBE_KINDS, unsubscribeKind } from '../unsubscribe-token'

const route = useRoute()
const errorText = useErrorText()
const site = usePublicSite()
const token = computed(() => {
  const t = route.query.t
  return typeof t === 'string' ? t : ''
})
const busy = ref(false)
const error = ref('')
/** Shown before the click: read from the token (unverified, display only); the server's answer wins. */
const kind = ref<string | null>(unsubscribeKind(token.value))
const done = ref(false)

const what = computed(() => {
  const k = kind.value
  return k && (UNSUBSCRIBE_KINDS as readonly string[]).includes(k)
    ? `unsubscribe.${k}`
    : 'unsubscribe.generic'
})

// Mail scanners prefetch links: nothing happens until the person clicks the button.
async function confirm() {
  busy.value = true
  error.value = ''
  try {
    const r = await api<UnsubscribeDto>('/api/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ t: token.value }),
    })
    kind.value = r.kind
    done.value = true
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="card mx-auto mt-16 max-w-md p-8 text-center">
    <h1 class="mb-2 text-lg font-semibold">{{ $t('unsubscribe.title') }}</h1>
    <template v-if="!token">
      <p class="error-text">{{ $t('unsubscribe.missing') }}</p>
    </template>
    <template v-else-if="done">
      <p class="text-sm font-medium" data-test="unsubscribed">{{ $t('unsubscribe.done') }}</p>
      <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">{{ $t(what) }}</p>
      <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">{{ $t('unsubscribe.doneHint') }}</p>
    </template>
    <template v-else>
      <p class="text-sm text-gray-500 dark:text-gray-400" data-test="unsubscribe-what">{{ $t(what) }}</p>
      <p v-if="error" class="error-text mt-3">{{ error }}</p>
      <button class="btn-primary mt-4" data-test="confirm-unsubscribe" :disabled="busy" @click="confirm">
        {{ busy ? $t('unsubscribe.working') : $t('unsubscribe.confirm') }}
      </button>
    </template>
    <a
      v-if="site"
      :href="site.openInSiteUrl"
      target="_top"
      rel="noopener"
      class="mt-4 block text-sm text-primary"
    >
      {{ $t('link.openInSite', { site: site.siteName }) }}
    </a>
  </section>
</template>
