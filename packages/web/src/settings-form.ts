import { onMounted, ref } from 'vue'
import { api } from './api'
import { useErrorText } from './format'

/**
 * Load-edit-save state for one settings endpoint (GET returns the DTO, PUT takes the full body and
 * returns the saved DTO). Saving is only possible once the stored values loaded, so defaults never
 * overwrite them; the "saved" notice goes away as soon as the form is edited again (`edited`).
 */
export function useSettingsForm<Dto, Body>(opts: {
  url: string
  fill: (dto: Dto) => void
  body: () => Body
  /** '' when the body may be sent, else the message to show instead. */
  validate?: (body: Body) => string
  onSaved?: (dto: Dto) => void
}) {
  const errorText = useErrorText()
  const error = ref('')
  const loadFailed = ref(false)
  const loaded = ref(false)
  const saved = ref(false)
  const busy = ref(false)

  async function load() {
    error.value = ''
    loadFailed.value = false
    try {
      opts.fill(await api<Dto>(opts.url))
      loaded.value = true
    } catch (e) {
      error.value = errorText(e)
      loadFailed.value = true
    }
  }

  async function save() {
    if (!loaded.value || busy.value) return
    error.value = ''
    saved.value = false
    const body = opts.body()
    const bad = opts.validate?.(body) ?? ''
    if (bad) {
      error.value = bad
      return
    }
    busy.value = true
    try {
      const dto = await api<Dto>(opts.url, { method: 'PUT', body: JSON.stringify(body) })
      opts.fill(dto)
      saved.value = true
      opts.onSaved?.(dto)
    } catch (e) {
      error.value = errorText(e)
    } finally {
      busy.value = false
    }
  }

  const edited = () => {
    saved.value = false
  }

  onMounted(load)
  return { error, loadFailed, loaded, saved, busy, load, save, edited }
}

/** PUT value of a write-only secret: omitted (undefined) keeps it, null clears it. */
export function secretValue(value: string, clear: boolean): string | null | undefined {
  if (clear) return null
  const v = value.trim()
  return v === '' ? undefined : v
}
