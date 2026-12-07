<script setup lang="ts">
import { computed, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { auth, isStaff } from './auth'
import LinkSessionBanner from './components/LinkSessionBanner.vue'
import { publicSite } from './site'
import { ui } from './ui'

const ON = '!bg-primary/10 !text-primary font-medium'
const { t, locale } = useI18n()
const route = useRoute()
// Link sessions and public pages (unsubscribe) show no navigation.
const showNav = computed(() => !!auth.user && !auth.scope && !route.meta.public)
watchEffect(() => {
  locale.value = ui.locale
  document.title = publicSite.value?.siteName || t('app.title')
})

type NavLink = { to: string; label: string; group?: string }

const links = computed(() => {
  const admin = auth.role === 'admin'
  const workspace = t('nav.groupWorkspace')
  const settings = t('nav.groupSettings')
  const email = t('nav.email')
  const reports = t('nav.groupReports')
  const data = t('nav.groupData')
  const l: NavLink[] = [{ to: '/', label: t('nav.myTickets') }]
  if (isStaff()) {
    l.push(
      { to: '/agent', label: t('nav.agent'), group: workspace },
      { to: '/agent/canned', label: t('nav.canned'), group: workspace },
      { to: '/me/notifications', label: t('nav.notifications'), group: workspace },
    )
  }
  if (admin) {
    l.push(
      { to: '/admin/settings/general', label: t('nav.general'), group: settings },
      { to: '/admin/team', label: t('nav.team'), group: settings },
      { to: '/admin/categories', label: t('nav.categories'), group: settings },
      { to: '/admin/tags', label: t('nav.tags'), group: settings },
      { to: '/admin/settings/workspace', label: t('nav.visibility'), group: settings },
      { to: '/admin/settings/sla', label: t('nav.sla'), group: settings },
      { to: '/admin/settings/limits', label: t('nav.limits'), group: settings },
      { to: '/admin/settings/attachments', label: t('nav.attachmentSettings'), group: settings },
      { to: '/admin/settings/user-context', label: t('nav.userContext'), group: settings },
      { to: '/admin/email/settings', label: t('nav.emailSettings'), group: email },
      { to: '/admin/email/templates', label: t('nav.emailTemplates'), group: email },
      { to: '/admin/email/outbox', label: t('nav.emailOutbox'), group: email },
      { to: '/admin/backups', label: t('nav.backups'), group: data },
      { to: '/admin/settings/retention', label: t('nav.retention'), group: data },
    )
  }
  if (isStaff()) l.push({ to: '/stats', label: t('nav.stats'), group: reports })
  if (admin) l.push({ to: '/admin/audit', label: t('nav.audit'), group: reports })
  return l
})
</script>

<template>
  <LinkSessionBanner v-if="auth.user && auth.scope" />
  <header
    v-if="showNav"
    class="border-b border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800"
  >
    <div class="mx-auto flex max-w-6xl items-center gap-6 px-4 py-2">
      <span v-if="!ui.embedded" class="flex shrink-0 items-center gap-2 font-semibold text-primary">
        <img
          v-if="publicSite?.logoUrl"
          :src="publicSite.logoUrl"
          alt=""
          class="h-7 max-w-32 object-contain"
          data-test="site-logo"
        />
        <span data-test="site-name">{{ publicSite?.siteName || $t('app.title') }}</span>
      </span>
      <nav class="flex flex-wrap gap-1 text-sm">
        <template v-for="(l, i) in links" :key="l.to">
        <span
          v-if="l.group && l.group !== links[i - 1]?.group"
          class="ml-2 self-center border-l border-gray-200 pl-3 text-xs text-gray-400 dark:border-gray-700"
        >
          {{ l.group }}
        </span>
        <RouterLink
          :to="l.to"
          class="rounded-lg px-3 py-1.5 text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
          :active-class="l.to === '/' ? '' : ON"
          :exact-active-class="ON"
        >
          {{ l.label }}
        </RouterLink>
        </template>
      </nav>
      <span class="ml-auto hidden text-xs text-gray-500 sm:inline">{{ auth.user?.username }}</span>
    </div>
  </header>
  <main class="mx-auto max-w-6xl px-4 py-6">
    <RouterView />
  </main>
</template>
