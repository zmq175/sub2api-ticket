import { reactive } from 'vue'

export type Locale = 'zh-CN' | 'en'

const UI_KEY = 'st_ui'

export const ui = reactive<{ locale: Locale; embedded: boolean; dark: boolean }>({
  locale: 'en',
  embedded: false,
  dark: false,
})

export function toLocale(lang: string | null | undefined): Locale {
  return lang?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

/** Reads theme/lang/ui_mode from the URL (falling back to the last stored values) and applies them. */
export function applyUiParams(loc: Location, storage: Storage) {
  const q = new URLSearchParams(loc.search)
  let saved: Record<string, string> = {}
  try {
    saved = JSON.parse(storage.getItem(UI_KEY) ?? '{}')
  } catch {
    saved = {}
  }
  const theme = q.get('theme') ?? saved.theme
  const lang = q.get('lang') ?? saved.lang ?? navigator.language
  const mode = q.get('ui_mode') ?? saved.ui_mode
  const next: Record<string, string> = {}
  if (theme) next.theme = theme
  if (lang) next.lang = lang
  if (mode) next.ui_mode = mode
  storage.setItem(UI_KEY, JSON.stringify(next))

  ui.dark = theme === 'dark'
  ui.locale = toLocale(lang)
  ui.embedded = mode === 'embedded'
  document.documentElement.classList.toggle('dark', ui.dark)
  document.documentElement.lang = ui.locale
}
