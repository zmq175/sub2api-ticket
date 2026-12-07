import { createApp } from 'vue'
import App from './App.vue'
import { api, setSessionInvalidHandler } from './api'
import { auth, markSessionExpired } from './auth'
import { i18n } from './i18n'
import { createAppRouter } from './router'
import { bootstrapSession } from './session'
import { loadPublicSite } from './site'
import './styles.css'
import { ui } from './ui'

async function main() {
  let router: ReturnType<typeof createAppRouter> | undefined
  setSessionInvalidHandler((code) => {
    markSessionExpired(code)
    router?.replace('/session-error')
  })
  const boot = bootstrapSession(window.location, sessionStorage, api)
  // After the URL's ui params are read (synchronously, above): branding applies when it arrives.
  loadPublicSite()
  const res = await boot
  i18n.global.locale.value = ui.locale
  if ('error' in res) {
    auth.error = res.error
    auth.code = 'code' in res ? (res.code ?? null) : null
    auth.linkExpired = 'linkExpired' in res
  } else {
    auth.user = res.user
    auth.role = res.role
    auth.scope = res.scope ?? null
  }
  router = createAppRouter()
  createApp(App).use(i18n).use(router).mount('#app')
}

main()
