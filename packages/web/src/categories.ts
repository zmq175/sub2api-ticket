import { ref } from 'vue'
import { api } from './api'
import type { CategoryDto } from './types'
import { ui } from './ui'

export const categories = ref<CategoryDto[]>([])
let loaded: Promise<void> | null = null

export function loadCategories(force = false): Promise<void> {
  if (!loaded || force) {
    loaded = api<CategoryDto[]>('/api/categories')
      .then((list) => {
        categories.value = list
      })
      .catch((e) => {
        loaded = null
        throw e
      })
  }
  return loaded
}

export function categoryName(id: string, list: CategoryDto[] = categories.value): string {
  const c = list.find((x) => x.id === id)
  if (!c) return '—'
  return ui.locale === 'zh-CN' ? c.nameZh : c.nameEn
}
