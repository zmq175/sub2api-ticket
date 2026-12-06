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
</script>

<template>
  <ol class="space-y-3">
    <li v-for="m in messages" :key="m.id">
      <p
        v-if="m.kind === 'event'"
        class="text-center text-xs text-gray-500 dark:text-gray-400"
      >
        {{ eventText(m) }} · {{ fmtTime(m.createdAt) }}
      </p>
      <div
        v-else
        class="card p-4"
        :class="
          m.kind === 'internal'
            ? 'border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40'
            : m.author?.isStaff
              ? 'border-primary/40'
              : ''
        "
      >
        <div class="mb-2 flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
          <span class="text-sm font-medium text-gray-900 dark:text-gray-100">
            {{ m.author?.username ?? $t('detail.systemAuthor') }}
          </span>
          <span
            v-if="m.author?.isStaff"
            class="rounded bg-primary/10 px-1.5 py-0.5 text-primary"
          >
            {{ $t('detail.staffBadge') }}
          </span>
          <span
            v-if="m.kind === 'internal'"
            class="rounded bg-amber-200 px-1.5 py-0.5 text-amber-900 dark:bg-amber-900 dark:text-amber-200"
          >
            {{ $t('detail.internalBadge') }}
          </span>
          <span class="ml-auto">{{ fmtTime(m.createdAt) }}</span>
        </div>
        <MarkdownView v-if="m.body" :source="m.body" />
        <AttachmentGallery :attachments="m.attachments ?? []" @expired="$emit('expired')" />
      </div>
    </li>
  </ol>
</template>
