<script setup lang="ts">
import { inject, ref } from 'vue'
import { FAB_SAFE } from '../shell'

defineProps<{ title: string; description?: string }>()
// True when this header is the first row inside sub2api's frame (no tab bar above it): it then
// keeps the top-right corner clear for sub2api's floating "open in new tab" button.
const fabSafe = inject(FAB_SAFE, ref(false))
</script>

<template>
  <!-- Wide: the whole row stops short of the button. Narrow: only the title line does, so the
       description and actions keep the full width under it. -->
  <header class="page-header" :class="fabSafe ? 'sm:pr-44' : ''">
    <div class="min-w-0">
      <h1 class="page-title" :class="fabSafe ? 'max-sm:pr-36' : ''">{{ title }}</h1>
      <p v-if="description" class="page-description">{{ description }}</p>
    </div>
    <div v-if="$slots.default" class="flex flex-wrap items-center gap-2 sm:ml-auto">
      <slot />
    </div>
  </header>
</template>
