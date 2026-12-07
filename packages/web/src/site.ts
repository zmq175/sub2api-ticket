import type { PublicSiteDto } from '@sub2api-ticket/shared'
import { ref } from 'vue'
import { api } from './api'
import { toLocale, ui } from './ui'

export type PublicSite = PublicSiteDto

/** Anonymous site info (branding, link pages, Turnstile key), shared by every page. */
export const publicSite = ref<PublicSite | null>(null)
let pending: Promise<PublicSite | null> | null = null

/**
 * Fetches `/api/public/site` once (`force` refetches past the HTTP cache, e.g. after an admin
 * changed the branding) and applies the branding. Never rejects: a failure leaves the defaults.
 */
export function loadPublicSite(force = false): Promise<PublicSite | null> {
  if (!pending || force) {
    const init: RequestInit = force ? { cache: 'no-store' } : {}
    pending = api<PublicSite>('/api/public/site', init).then(
      (s) => {
        publicSite.value = s
        applyBranding(s)
        return s
      },
      () => {
        pending = null
        return null
      },
    )
  }
  return pending
}

/** Site info for link error, banner and unsubscribe pages. */
export function usePublicSite() {
  loadPublicSite()
  return publicSite
}

/** Theme color into `--brand` (read by the Tailwind `primary` color); default language without a URL `lang`. */
export function applyBranding(s: Partial<PublicSite>) {
  const root = document.documentElement
  if (s.primaryColor && /^#[0-9a-f]{6}$/i.test(s.primaryColor)) {
    root.style.setProperty('--brand', s.primaryColor)
  }
  if (!ui.langFromUrl && (s.defaultLocale === 'zh' || s.defaultLocale === 'en')) {
    ui.locale = toLocale(s.defaultLocale)
    root.lang = ui.locale
  }
}
