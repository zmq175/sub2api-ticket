<script setup lang="ts">
import { usePublicSite } from '../site'

const site = usePublicSite()
</script>

<template>
  <div
    class="border-b border-amber-200 bg-amber-50 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
    role="status"
    data-test="link-banner"
  >
    <div class="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 py-2">
      <span>{{ $t('link.banner') }}</span>
      <a
        v-if="site"
        :href="site.openInSiteUrl"
        target="_top"
        rel="noopener"
        class="btn-ghost ml-auto"
        data-test="open-in-site"
      >
        {{ $t('link.openInSite', { site: site.siteName }) }}
      </a>
    </div>
  </div>
</template>
