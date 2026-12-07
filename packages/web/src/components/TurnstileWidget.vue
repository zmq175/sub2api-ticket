<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { loadTurnstile, type TurnstileApi } from '../turnstile'
import { ui } from '../ui'

const props = defineProps<{ siteKey: string }>()
/** The current token; '' while none is valid (not solved yet, expired or failed). */
const token = defineModel<string>('token', { required: true })

const el = ref<HTMLElement | null>(null)
const failed = ref(false)
let turnstile: TurnstileApi | null = null
let widgetId: string | undefined
let unmounted = false

onMounted(() => {
  loadTurnstile().then(
    (t) => {
      if (unmounted || !el.value) return
      turnstile = t
      widgetId = t.render(el.value, {
        sitekey: props.siteKey,
        language: ui.locale === 'zh-CN' ? 'zh-cn' : 'en',
        callback: (v) => {
          token.value = v
        },
        'expired-callback': () => {
          token.value = ''
        },
        'error-callback': () => {
          token.value = ''
        },
      })
    },
    () => {
      if (!unmounted) failed.value = true
    },
  )
})

onBeforeUnmount(() => {
  unmounted = true
  if (turnstile && widgetId) turnstile.remove(widgetId)
})

defineExpose({
  /** Tokens are single use: after any submit that reached the server, ask for a new one. */
  reset() {
    token.value = ''
    if (turnstile && widgetId) turnstile.reset(widgetId)
  },
})
</script>

<template>
  <div data-test="turnstile">
    <div ref="el" />
    <p v-if="failed" class="error-text text-sm" role="alert">{{ $t('turnstile.loadFailed') }}</p>
  </div>
</template>
