import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it } from 'vitest'
import MessageTimeline from '../src/components/MessageTimeline.vue'
import { i18n } from '../src/i18n'
import type { MessageDto } from '../src/types'
import { ui } from '../src/ui'

const ev = (event: MessageDto['event']): MessageDto => ({
  id: 'm',
  kind: 'event',
  attachments: [],
  body: '',
  author: null,
  event,
  createdAt: 1_700_000_000_000,
})

function render(event: MessageDto['event'], locale: 'zh-CN' | 'en') {
  ui.locale = locale
  i18n.global.locale.value = locale
  return mount(MessageTimeline, {
    props: { messages: [ev(event)] },
    global: { plugins: [i18n] },
  }).text()
}

beforeEach(() => {
  ui.locale = 'zh-CN'
})

describe('MessageTimeline events (TicketEventPayload shapes)', () => {
  it('renders assignee username, never the object', () => {
    const t = render({ type: 'assignee', from: null, to: { id: 'u1', username: 'bob' } }, 'zh-CN')
    expect(t).toContain('「bob」')
    expect(t).not.toContain('object')
  })

  it('renders unassigned when assignee cleared', () => {
    expect(
      render({ type: 'assignee', from: { id: 'u1', username: 'bob' }, to: null }, 'en'),
    ).toContain('"Unassigned"')
  })

  it('renders category names in the active locale', () => {
    const e = {
      type: 'category' as const,
      from: { id: 'c1', nameZh: '账单', nameEn: 'Billing' },
      to: { id: 'c2', nameZh: '技术', nameEn: 'Tech' },
    }
    const zh = render(e, 'zh-CN')
    expect(zh).toContain('「账单」')
    expect(zh).toContain('「技术」')
    const en = render(e, 'en')
    expect(en).toContain('"Billing"')
    expect(en).toContain('"Tech"')
    expect(en).not.toContain('c2')
  })

  it('renders status and priority labels', () => {
    expect(render({ type: 'status', from: 'open', to: 'waiting_user' }, 'zh-CN')).toContain(
      '「等待用户」',
    )
    expect(render({ type: 'priority', from: 'low', to: 'urgent' }, 'zh-CN')).toContain('「紧急」')
  })
})
