<script setup lang="ts">
import { computed, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { auth, isStaff } from './auth'
import { ui } from './ui'

const ON = '!bg-primary/10 !text-primary font-medium'
const { t, locale } = useI18n()
watchEffect(() => {
  locale.value = ui.locale
  document.title = t('app.title')
})

const links = computed(() => {
  const l = [{ to: '/', label: t('nav.myTickets') }]
  if (isStaff()) l.push({ to: '/agent', label: t('nav.agent') })
  if (auth.role === 'admin') {
    l.push(
      { to: '/admin/team', label: t('nav.team') },
      { to: '/admin/categories', label: t('nav.categories') },
      { to: '/admin/settings/attachments', label: t('nav.attachmentSettings') },
    )
  }
  return l
})
</script>

<template>
  <header
    v-if="auth.user"
    class="border-b border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800"
  >
    <div class="mx-auto flex max-w-6xl items-center gap-6 px-4 py-2">
      <span v-if="!ui.embedded" class="font-semibold text-primary">{{ $t('app.title') }}</span>
      <nav class="flex flex-wrap gap-1 text-sm">
        <RouterLink
          v-for="l in links"
          :key="l.to"
          :to="l.to"
          class="rounded-lg px-3 py-1.5 text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
          :active-class="l.to === '/' ? '' : ON"
          :exact-active-class="ON"
        >
          {{ l.label }}
        </RouterLink>
      </nav>
      <span class="ml-auto hidden text-xs text-gray-500 sm:inline">{{ auth.user.username }}</span>
    </div>
  </header>
  <main class="mx-auto max-w-6xl px-4 py-6">
    <RouterView />
  </main>
</template>
