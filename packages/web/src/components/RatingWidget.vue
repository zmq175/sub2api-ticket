<script setup lang="ts">
import type { TicketRatingDto } from '@sub2api-ticket/shared'
import { nextTick, onMounted, ref, watch } from 'vue'
import { ApiError, api } from '../api'
import { useErrorText } from '../format'

const props = defineProps<{ ticketNumber: number; rating: TicketRatingDto | null | undefined }>()
/** The server already had a rating (409 ALREADY_RATED): the parent reloads the ticket. */
const emit = defineEmits<{ stale: [] }>()

const COMMENT_MAX = 1000
const STARS = [1, 2, 3, 4, 5] as const

const errorText = useErrorText()
const root = ref<HTMLElement | null>(null)
const current = ref<TicketRatingDto | null>(props.rating ?? null)
const stars = ref(0)
const comment = ref('')
const busy = ref(false)
const error = ref('')

// A reload only ever adds a rating (it cannot be changed or removed).
watch(
  () => props.rating,
  (r) => {
    if (r) current.value = r
  },
)

onMounted(async () => {
  // Mail links point here with `#rate` (the ticket loads first, so the browser's own jump missed it).
  if (window.location.hash === '#rate') {
    await nextTick()
    root.value?.scrollIntoView({ block: 'center' })
  }
})

async function submit() {
  if (!stars.value || busy.value) return
  busy.value = true
  error.value = ''
  const text = comment.value.trim()
  try {
    await api(`/api/tickets/${props.ticketNumber}/rating`, {
      method: 'POST',
      body: JSON.stringify(text ? { rating: stars.value, comment: text } : { rating: stars.value }),
    })
    current.value = { rating: stars.value, comment: text || null, at: Date.now() }
  } catch (e) {
    error.value = errorText(e)
    if (e instanceof ApiError && e.code === 'ALREADY_RATED') emit('stale')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section id="rate" ref="root" class="card space-y-3 p-4" :aria-label="$t('rating.title')">
    <h2 class="text-sm font-semibold">{{ $t('rating.title') }}</h2>
    <p v-if="error" class="error-text" role="alert">{{ error }}</p>
    <div v-if="current" role="group" data-test="rated" :aria-label="$t('rating.ratedLabel', { n: current.rating })">
      <p class="text-lg leading-none text-amber-500" aria-hidden="true">
        <span v-for="n in STARS" :key="n">{{ n <= current.rating ? '★' : '☆' }}</span>
      </p>
      <p v-if="current.comment" class="mt-2 whitespace-pre-wrap text-sm">{{ current.comment }}</p>
      <p class="mt-2 text-xs text-gray-500">{{ $t('rating.thanks') }}</p>
    </div>
    <form v-else class="space-y-3" data-test="rate-form" @submit.prevent="submit">
      <div class="flex gap-1" role="radiogroup" :aria-label="$t('rating.title')">
        <button
          v-for="n in STARS"
          :key="n"
          type="button"
          role="radio"
          class="text-2xl leading-none"
          :class="n <= stars ? 'text-amber-500' : 'text-gray-300 dark:text-gray-600'"
          :aria-checked="n === stars"
          :aria-label="$t('rating.star', { n })"
          :data-test="`star-${n}`"
          @click="stars = n"
        >
          ★
        </button>
      </div>
      <label class="block">
        <span class="label">{{ $t('rating.comment') }} <span class="font-normal text-gray-500">{{ $t('common.optional') }}</span></span>
        <textarea
          v-model="comment"
          class="input"
          rows="3"
          :maxlength="COMMENT_MAX"
          data-test="rate-comment"
        />
      </label>
      <div class="flex justify-end">
        <button class="btn-primary" :disabled="busy || !stars" data-test="rate-submit">
          {{ busy ? $t('rating.submitting') : $t('rating.submit') }}
        </button>
      </div>
    </form>
  </section>
</template>
