import { createApp } from 'vue'
import App from './App.vue'
import { api, setSessionInvalidHandler } from './api'
import { auth } from './auth'
import { i18n } from './i18n'
import { router } from './router'
import { bootstrapSession } from './session'
import './styles.css'
import { ui } from './ui'

async function main() {
  setSessionInvalidHandler(() => {
    auth.user = null
    auth.error = 'EXPIRED'
    router.replace('/session-error')
  })
  const res = await bootstrapSession(window.location, sessionStorage, api)
  i18n.global.locale.value = ui.locale
  if ('error' in res) {
    auth.error = res.error
    auth.code = res.code ?? null
  } else {
    auth.user = res.user
    auth.role = res.role
  }
  createApp(App).use(i18n).use(router).mount('#app')
}

main()
