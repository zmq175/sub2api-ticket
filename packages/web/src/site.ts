import { ref } from 'vue'
import { api } from './api'

export type PublicSite = { siteName: string; openInSiteUrl: string }

/** Anonymous site info for the link error page, the link banner and the unsubscribe page. */
export function usePublicSite() {
  const site = ref<PublicSite | null>(null)
  api<PublicSite>('/api/public/site').then(
    (s) => {
      site.value = s
    },
    () => {},
  )
  return site
}
