<script setup lang="ts">
import { computed, provide, watchEffect } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { auth, isStaff } from './auth'
import LinkSessionBanner from './components/LinkSessionBanner.vue'
import { FAB_SAFE } from './shell'
import { publicSite } from './site'
import { ui } from './ui'

const { t, locale } = useI18n()
const route = useRoute()
const router = useRouter()
watchEffect(() => {
  locale.value = ui.locale
  document.title = publicSite.value?.siteName || t('app.title')
})

type NavLink = { to: string; label: string; active: (path: string) => boolean }
type NavGroup = { label: string; links: { to: string; label: string }[] }

const isAdmin = computed(() => auth.role === 'admin')
const signedIn = computed(() => !!auth.user && !auth.scope && !route.meta.public)
const inSettings = (p: string) => p.startsWith('/admin/') || p === '/me/notifications'

// One row of tabs for the people who answer tickets. Users have one place to be (their tickets),
// so they get no tabs at all.
const tabs = computed<NavLink[]>(() => {
  if (!isStaff()) return []
  return [
    {
      to: '/',
      label: t('nav.myTickets'),
      active: (p) => p === '/' || p === '/new' || p.startsWith('/t/'),
    },
    {
      to: '/agent',
      label: t('nav.agent'),
      active: (p) => p === '/agent' || p.startsWith('/agent/t/'),
    },
    { to: '/agent/canned', label: t('nav.canned'), active: (p) => p === '/agent/canned' },
    { to: '/stats', label: t('nav.stats'), active: (p) => p === '/stats' },
    {
      to: isAdmin.value ? '/admin/settings/general' : '/me/notifications',
      label: t('nav.groupSettings'),
      active: inSettings,
    },
  ]
})

const settingsGroups = computed<NavGroup[]>(() => [
  {
    label: t('nav.groupPersonal'),
    links: [{ to: '/me/notifications', label: t('nav.notifications') }],
  },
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

const showTabs = computed(() => signedIn.value && tabs.value.length > 0)
// Outside sub2api (email links, a new tab) the page needs its own identity bar.
const showBrandBar = computed(() => signedIn.value && !ui.embedded)
const showSettingsNav = computed(() => signedIn.value && isAdmin.value && inSettings(route.path))
// Inside sub2api, the first row of the page sits under sub2api's floating "open in new tab" button.
provide(
  FAB_SAFE,
  computed(() => ui.embedded && !showTabs.value),
)
const frame = computed(() => (ui.embedded ? 'px-4 sm:px-6' : 'mx-auto max-w-6xl px-4 sm:px-6'))
const goTo = (e: Event) => router.push((e.target as HTMLSelectElement).value)
</script>

<template>
  <LinkSessionBanner v-if="auth.user && auth.scope" />
  <header
    v-if="showBrandBar"
    class="border-b border-gray-200/80 bg-white/80 backdrop-blur dark:border-dark-800 dark:bg-dark-900/80"
  >
    <div :class="frame" class="flex h-14 items-center gap-3">
      <img
        v-if="publicSite?.logoUrl"
        :src="publicSite.logoUrl"
        alt=""
        class="h-7 max-w-32 object-contain"
        data-test="site-logo"
      />
      <span class="font-semibold text-gray-900 dark:text-white" data-test="site-name">
        {{ publicSite?.siteName || $t('app.title') }}
      </span>
      <span class="ml-auto truncate text-sm text-gray-500 dark:text-dark-400">
        {{ auth.user?.username }}
      </span>
    </div>
  </header>

  <div :class="frame">
    <!-- The divider is an inset shadow, not a border: a tab's underline pulled over a border would
         overflow by 1px and give this horizontally scrolling row a vertical scrollbar. -->
    <nav
      v-if="showTabs"
      class="flex gap-1 overflow-x-auto pt-2 shadow-[inset_0_-1px_0_var(--color-gray-200)] [scrollbar-width:none] dark:shadow-[inset_0_-1px_0_var(--color-dark-700)] [&::-webkit-scrollbar]:hidden"
      :class="ui.embedded ? 'fab-safe' : ''"
      data-test="main-nav"
    >
      <RouterLink
        v-for="tab in tabs"
        :key="tab.label"
        :to="tab.to"
        class="shrink-0 border-b-2 px-3 py-3 text-sm font-medium whitespace-nowrap transition-colors"
        :class="
          tab.active(route.path)
            ? 'border-primary text-primary-ink dark:text-primary-ink-dark'
            : 'border-transparent text-gray-500 hover:border-gray-300 hover:text-gray-800 dark:text-dark-400 dark:hover:border-dark-600 dark:hover:text-gray-200'
        "
        :aria-current="tab.active(route.path) ? 'page' : undefined"
      >
        {{ tab.label }}
      </RouterLink>
    </nav>

    <div class="pb-10" :class="showTabs ? 'pt-6' : 'pt-5 sm:pt-6'">
      <div v-if="showSettingsNav" class="gap-8 md:grid md:grid-cols-[12rem_minmax(0,1fr)]">
        <label class="mb-5 block md:hidden">
          <span class="sr-only">{{ $t('nav.groupSettings') }}</span>
          <select class="input" :value="route.path" data-test="settings-select" @change="goTo">
            <optgroup v-for="g in settingsGroups" :key="g.label" :label="g.label">
              <option v-for="l in g.links" :key="l.to" :value="l.to">{{ l.label }}</option>
            </optgroup>
          </select>
        </label>
        <nav class="hidden space-y-6 md:block" data-test="admin-nav">
          <div v-for="g in settingsGroups" :key="g.label">
            <p
              class="mb-2 px-3 text-xs font-semibold tracking-wider text-gray-400 dark:text-dark-500"
            >
              {{ g.label }}
            </p>
            <div class="space-y-0.5">
              <RouterLink
                v-for="l in g.links"
                :key="l.to"
                :to="l.to"
                class="block rounded-xl px-3 py-2 text-sm font-medium transition-colors"
                :class="
                  route.path === l.to
                    ? 'bg-primary-soft text-primary-ink dark:bg-primary/15 dark:text-primary-ink-dark'
                    : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900 dark:text-dark-300 dark:hover:bg-dark-800 dark:hover:text-white'
                "
                :aria-current="route.path === l.to ? 'page' : undefined"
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
  </div>
</template>
