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
watchEffect(() => {
  locale.value = ui.locale
  document.title = publicSite.value?.siteName || t('app.title')
})

type NavLink = { to: string; label: string; match?: string }
type NavGroup = { label: string; links: NavLink[] }

const isAdmin = computed(() => auth.role === 'admin')

// Top bar: the few places people switch between all day. Admin pages live behind one "Admin"
// entry and get their own sidebar, so the bar stays one short row inside the sub2api iframe.
const links = computed(() => {
  const l: NavLink[] = [{ to: '/', label: t('nav.myTickets') }]
  if (isStaff()) {
    l.push(
      { to: '/agent', label: t('nav.agent') },
      { to: '/agent/canned', label: t('nav.canned') },
      { to: '/me/notifications', label: t('nav.notifications') },
      { to: '/stats', label: t('nav.stats') },
    )
  }
  if (isAdmin.value) {
    l.push({ to: '/admin/settings/general', label: t('nav.admin'), match: '/admin/' })
  }
  return l
})

const adminGroups = computed<NavGroup[]>(() => [
  {
    label: t('nav.groupSettings'),
    links: [
      { to: '/admin/settings/general', label: t('nav.general') },
      { to: '/admin/team', label: t('nav.team') },
      { to: '/admin/categories', label: t('nav.categories') },
      { to: '/admin/tags', label: t('nav.tags') },
      { to: '/admin/settings/workspace', label: t('nav.visibility') },
      { to: '/admin/settings/sla', label: t('nav.sla') },
      { to: '/admin/settings/limits', label: t('nav.limits') },
      { to: '/admin/settings/attachments', label: t('nav.attachmentSettings') },
      { to: '/admin/settings/user-context', label: t('nav.userContext') },
    ],
  },
  {
    label: t('nav.email'),
    links: [
      { to: '/admin/email/settings', label: t('nav.emailSettings') },
      { to: '/admin/email/templates', label: t('nav.emailTemplates') },
      { to: '/admin/email/outbox', label: t('nav.emailOutbox') },
    ],
  },
  {
    label: t('nav.groupData'),
    links: [
      { to: '/admin/backups', label: t('nav.backups') },
      { to: '/admin/settings/retention', label: t('nav.retention') },
    ],
  },
  {
    label: t('nav.groupReports'),
    links: [{ to: '/admin/audit', label: t('nav.audit') }],
  },
])

// Link sessions and public pages (unsubscribe) show no navigation. Inside sub2api a plain user
// has only "My tickets": sub2api already titles the page, so the bar would be empty chrome.
const showNav = computed(
  () =>
    !!auth.user && !auth.scope && !route.meta.public && !(ui.embedded && links.value.length === 1),
)
const showAdminNav = computed(
  () => showNav.value && isAdmin.value && route.path.startsWith('/admin/'),
)
const isActive = (l: NavLink) =>
  l.match
    ? route.path.startsWith(l.match)
    : l.to === '/'
      ? route.path === '/'
      : route.path.startsWith(l.to)
// Embedded, the iframe is the whole sub2api content area: use its width instead of a centred column.
const frame = computed(() => (ui.embedded ? 'px-6' : 'mx-auto max-w-6xl px-4'))
</script>

<template>
  <LinkSessionBanner v-if="auth.user && auth.scope" />
  <header
    v-if="showNav"
    class="border-b border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800"
  >
    <div :class="frame" class="flex items-center gap-6 py-2">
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
      <nav class="flex flex-wrap gap-1 text-sm" data-test="main-nav">
        <RouterLink
          v-for="l in links"
          :key="l.to"
          :to="l.to"
          class="rounded-lg px-3 py-1.5 text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
          :class="isActive(l) ? ON : ''"
        >
          {{ l.label }}
        </RouterLink>
      </nav>
      <span v-if="!ui.embedded" class="ml-auto hidden text-xs text-gray-500 sm:inline">
        {{ auth.user?.username }}
      </span>
    </div>
  </header>
  <div :class="frame" class="py-6">
    <div v-if="showAdminNav" class="gap-8 md:grid md:grid-cols-[11rem_minmax(0,1fr)]">
      <nav
        class="mb-6 flex flex-wrap gap-x-6 gap-y-4 text-sm md:mb-0 md:block md:space-y-5"
        data-test="admin-nav"
      >
        <div v-for="g in adminGroups" :key="g.label">
          <div class="mb-1 px-3 text-xs font-medium text-gray-400">{{ g.label }}</div>
          <div class="flex flex-wrap gap-1 md:flex-col">
            <RouterLink
              v-for="l in g.links"
              :key="l.to"
              :to="l.to"
              class="rounded-lg px-3 py-1.5 text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
              :class="route.path === l.to ? ON : ''"
            >
              {{ l.label }}
            </RouterLink>
          </div>
        </div>
      </nav>
      <main class="min-w-0">
        <RouterView />
      </main>
    </div>
    <main v-else>
      <RouterView />
    </main>
  </div>
</template>
