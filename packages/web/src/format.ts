import { useI18n } from 'vue-i18n'
import { ApiError } from './api'
import { ui } from './ui'

export function fmtTime(ms: number | null | undefined): string {
  if (ms == null) return '—'
  return new Intl.DateTimeFormat(ui.locale, { dateStyle: 'medium', timeStyle: 'short' }).format(ms)
}

/** Returns a function that turns any thrown value into localized user-facing text. */
export function useErrorText() {
  const { t, te } = useI18n()
  return (e: unknown): string => {
    if (e instanceof ApiError) {
      if (te(`errors.${e.code}`)) return t(`errors.${e.code}`)
      return e.message || t('errors.unknown')
    }
    return t('errors.unknown')
  }
}
