<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { fmtTime } from '../format'
import type { MessageDto } from '../types'
import { ui } from '../ui'
import AttachmentGallery from './AttachmentGallery.vue'
import MarkdownView from './MarkdownView.vue'

defineProps<{ messages: MessageDto[] }>()
defineEmits<{ expired: [] }>()
const { t, te } = useI18n()

const label = (ns: 'status' | 'priority', v: string) => (te(`${ns}.${v}`) ? t(`${ns}.${v}`) : v)

function eventText(m: MessageDto): string {
  const e = m.event
  if (!e) return t('detail.eventGeneric')
  switch (e.type) {
    case 'status':
      return t('detail.eventStatus', { from: label('status', e.from), to: label('status', e.to) })
    case 'priority':
      return t('detail.eventPriority', {
        from: label('priority', e.from),
        to: label('priority', e.to),
      })
    case 'category': {
      const name = (c: { nameZh: string; nameEn: string } | null) =>
        c ? (ui.locale === 'zh-CN' ? c.nameZh : c.nameEn) : t('common.none')
      return t('detail.eventCategory', { from: name(e.from), to: name(e.to) })
    }
    case 'assignee':
      return t('detail.eventAssignee', { to: e.to?.username ?? t('common.unassigned') })
    default:
      return t('detail.eventGeneric')
  }
}

const initial = (m: MessageDto) =>
  (m.author?.username ?? '?').trim().slice(0, 1).toUpperCase() || '?'
</script>

<template>
  <ol class="space-y-4">
    <li v-for="m in messages" :key="m.id">
      <p
        v-if="m.kind === 'event'"
        class="flex items-center gap-3 text-xs text-gray-400 dark:text-dark-500"
      >
        <span class="h-px flex-1 bg-gray-200 dark:bg-dark-700" aria-hidden="true" />
        <span class="text-center">{{ eventText(m) }} · {{ fmtTime(m.createdAt) }}</span>
        <span class="h-px flex-1 bg-gray-200 dark:bg-dark-700" aria-hidden="true" />
      </p>
      <div v-else class="flex gap-3">
        <span
          class="mt-1 hidden size-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold sm:flex"
          :class="
            m.kind === 'internal'
              ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
              : m.author?.isStaff
                ? 'bg-primary-soft text-primary-ink dark:bg-primary/20 dark:text-primary-ink-dark'
                : 'bg-gray-100 text-gray-600 dark:bg-dark-700 dark:text-dark-300'
          "
          aria-hidden="true"
          >{{ initial(m) }}</span
        >
        <div
          class="card min-w-0 flex-1 p-4 sm:px-5"
          :class="
            m.kind === 'internal'
              ? '!border-amber-200 !bg-amber-50 dark:!border-amber-900/60 dark:!bg-amber-950/30'
              : m.author?.isStaff
                ? '!border-primary/25'
                : ''
          "
        >
          <div class="mb-2 flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-dark-400">
            <span class="text-sm font-semibold text-gray-900 dark:text-gray-100">
              {{ m.author?.username ?? $t('detail.systemAuthor') }}
            </span>
            <span
              v-if="m.author?.isStaff"
              class="badge bg-primary-soft text-primary-ink dark:bg-primary/15 dark:text-primary-ink-dark"
            >
              {{ $t('detail.staffBadge') }}
            </span>
            <span
              v-if="m.kind === 'internal'"
              class="badge bg-amber-200/70 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200"
            >
              {{ $t('detail.internalBadge') }}
            </span>
            <span class="ml-auto">{{ fmtTime(m.createdAt) }}</span>
          </div>
          <MarkdownView v-if="m.body" :source="m.body" />
          <AttachmentGallery :attachments="m.attachments ?? []" @expired="$emit('expired')" />
        </div>
      </div>
    </li>
  </ol>
</template>
