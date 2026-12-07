import type { Role } from '@sub2api-ticket/shared'
import { createRouter, createWebHistory } from 'vue-router'
import { auth } from './auth'

declare module 'vue-router' {
  interface RouteMeta {
    roles?: Role[]
    public?: boolean
  }
}

const STAFF: Role[] = ['agent', 'admin']
const ADMIN: Role[] = ['admin']

/**
 * Must be called AFTER bootstrapSession: createWebHistory() snapshots window.location, so a router
 * built at import time would write the token-bearing URL back into the address bar.
 */
export function createAppRouter() {
  const router = createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/', component: () => import('./pages/MyTickets.vue') },
      { path: '/new', component: () => import('./pages/NewTicket.vue') },
      { path: '/t/:number', component: () => import('./pages/TicketDetail.vue') },
      {
        path: '/agent',
        component: () => import('./pages/AgentQueue.vue'),
        meta: { roles: STAFF },
      },
      {
        path: '/agent/canned',
        component: () => import('./pages/CannedReplies.vue'),
        meta: { roles: STAFF },
      },
      {
        path: '/agent/t/:number',
        component: () => import('./pages/TicketDetail.vue'),
        meta: { roles: STAFF },
      },
      {
        path: '/admin/team',
        component: () => import('./pages/TeamAdmin.vue'),
        meta: { roles: ['admin'] },
      },
      {
        path: '/admin/categories',
        component: () => import('./pages/CategoriesAdmin.vue'),
        meta: { roles: ['admin'] },
      },
      ...(
        [
          ['/admin/settings/general', () => import('./pages/GeneralSettingsAdmin.vue')],
          ['/admin/settings/limits', () => import('./pages/LimitsAdmin.vue')],
          ['/admin/settings/sla', () => import('./pages/SlaAdmin.vue')],
          ['/admin/settings/workspace', () => import('./pages/WorkspaceAdmin.vue')],
          ['/admin/settings/user-context', () => import('./pages/UserContextAdmin.vue')],
          ['/admin/tags', () => import('./pages/TagsAdmin.vue')],
          ['/admin/audit', () => import('./pages/AuditLog.vue')],
          ['/admin/backups', () => import('./pages/BackupsAdmin.vue')],
          ['/admin/settings/retention', () => import('./pages/RetentionAdmin.vue')],
        ] as const
      ).map(([path, component]) => ({ path, component, meta: { roles: ADMIN } })),
      {
        path: '/stats',
        component: () => import('./pages/Stats.vue'),
        meta: { roles: STAFF },
      },
      {
        path: '/admin/settings/attachments',
        component: () => import('./pages/AttachmentSettingsAdmin.vue'),
        meta: { roles: ['admin'] },
      },
      {
        path: '/admin/email/settings',
        component: () => import('./pages/EmailSettingsAdmin.vue'),
        meta: { roles: ['admin'] },
      },
      {
        path: '/admin/email/templates',
        component: () => import('./pages/EmailTemplatesAdmin.vue'),
        meta: { roles: ['admin'] },
      },
      {
        path: '/admin/email/outbox',
        component: () => import('./pages/EmailOutboxAdmin.vue'),
        meta: { roles: ['admin'] },
      },
      {
        path: '/me/notifications',
        component: () => import('./pages/NotificationPrefs.vue'),
        meta: { roles: STAFF },
      },
      {
        path: '/unsubscribe',
        component: () => import('./pages/Unsubscribe.vue'),
        meta: { public: true },
      },
      {
        path: '/session-error',
        component: () => import('./pages/SessionError.vue'),
        meta: { public: true },
      },
      { path: '/:pathMatch(.*)*', redirect: '/' },
    ],
  })

  router.beforeEach((to) => {
    if (to.meta.public) return true
    if (!auth.user) return { path: '/session-error', replace: true }
    if (auth.scope) {
      // A link session may only see its own ticket (agent or user variant by role).
      const home = `${auth.role === 'user' ? '' : '/agent'}/t/${auth.scope.ticketNumber}`
      return to.path === home ? true : { path: home, replace: true }
    }
    if (to.meta.roles && !to.meta.roles.includes(auth.role)) return { path: '/', replace: true }
    return true
  })
  return router
}
