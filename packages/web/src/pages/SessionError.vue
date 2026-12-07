<script setup lang="ts">
import { computed } from 'vue'
import { auth } from '../auth'
import { usePublicSite } from '../site'

const LINK_CODES = ['LINKS_DISABLED', 'LINK_INVALID', 'LINK_EXPIRED']
const linkError = computed(() => !!auth.code && LINK_CODES.includes(auth.code))
/** An email-link session ran out: reopen the link from the mail, or open the ticket in the site. */
const linkExpired = computed(() => auth.error === 'EXPIRED' && auth.linkExpired)
const site = linkError.value || linkExpired.value ? usePublicSite() : null

const key = computed(() =>
  auth.error === 'NO_TOKEN'
    ? 'noToken'
    : auth.error === 'EXCHANGE_FAILED'
      ? 'exchangeFailed'
      : 'expired',
)
</script>

<template>
  <section class="card mx-auto mt-16 max-w-md p-8 text-center">
    <template v-if="linkError">
      <h1 class="mb-2 text-lg font-semibold">{{ $t('link.errorTitle') }}</h1>
      <p class="text-sm text-gray-500 dark:text-gray-400">{{ $t(`errors.${auth.code}`) }}</p>
      <a
        v-if="site"
        :href="site.openInSiteUrl"
        target="_top"
        rel="noopener"
        class="btn-primary mt-4 inline-flex"
        data-test="open-in-site"
      >
        {{ $t('link.openInSite', { site: site.siteName }) }}
      </a>
    </template>
    <template v-else-if="linkExpired">
      <h1 class="mb-2 text-lg font-semibold">{{ $t('link.expiredTitle') }}</h1>
      <p class="text-sm text-gray-500 dark:text-gray-400">{{ $t('link.expiredHint') }}</p>
      <a
        v-if="site?.openInSiteUrl"
        :href="site.openInSiteUrl"
        target="_top"
        rel="noopener"
        class="btn-primary mt-4 inline-flex"
        data-test="open-in-site"
      >
        {{ $t('link.openInSite', { site: site.siteName }) }}
      </a>
    </template>
    <template v-else>
      <h1 class="mb-2 text-lg font-semibold">{{ $t(`session.${key}Title`) }}</h1>
      <p class="text-sm text-gray-500 dark:text-gray-400">{{ $t(`session.${key}Hint`) }}</p>
      <p v-if="auth.code" class="mt-3 text-xs text-gray-400">{{ auth.code }}</p>
    </template>
  </section>
</template>
