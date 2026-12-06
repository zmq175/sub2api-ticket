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
      {
        path: '/admin/settings/attachments',
        component: () => import('./pages/AttachmentSettingsAdmin.vue'),
        meta: { roles: ['admin'] },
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
    if (to.meta.roles && !to.meta.roles.includes(auth.role)) return { path: '/', replace: true }
    return true
  })
  return router
}
