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

/** Returns a function that shows a number of minutes as hours and minutes ("8 h", "1 h 30 min"). */
export function useMinutesText() {
  const { t } = useI18n()
  return (minutes: number | null | undefined): string => {
    if (minutes == null || !Number.isFinite(minutes)) return '—'
    const total = Math.round(minutes)
    const h = Math.floor(total / 60)
    const m = total % 60
    if (h === 0) return t('sla.duration.m', { m })
    return m === 0 ? t('sla.duration.h', { h }) : t('sla.duration.hm', { h, m })
  }
}

const CONTEXT_LABELS = new Set(['apiKeyName', 'group', 'model', 'requestId', 'occurredAt'])

/** Returns a function that turns a ticket's `context` into labelled [label, value] rows. */
export function useContextEntries() {
  const { t } = useI18n()
  return (context: Record<string, unknown> | null | undefined): [string, string][] =>
    Object.entries(context ?? {}).map(([k, v]) => [
      CONTEXT_LABELS.has(k) ? t(`newTicket.${k}`) : k,
      k === 'occurredAt' && typeof v === 'number' ? fmtTime(v) : String(v),
    ])
}
