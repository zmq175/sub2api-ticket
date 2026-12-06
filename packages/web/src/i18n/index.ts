import { createI18n } from 'vue-i18n'
import { ui } from '../ui'
import en from './en'
import zh from './zh-CN'

export const i18n = createI18n({
  legacy: false,
  locale: ui.locale,
  fallbackLocale: 'en',
  messages: { 'zh-CN': zh, en },
})
