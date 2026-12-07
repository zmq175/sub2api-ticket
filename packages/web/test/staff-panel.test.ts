import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import StaffPanel from '../src/components/StaffPanel.vue'
import { i18n } from '../src/i18n'
import type { TicketDto } from '../src/types'

const ticket = (status: TicketDto['status']): TicketDto => ({
  id: 't',
  number: 1,
  numberLabel: '#000001',
  subject: 's',
  categoryId: 'c',
  priority: 'normal',
  status,
  requester: { id: 'u', email: 'u@x.com', username: 'u' },
  assignee: null,
  context: null,
  createdAt: 1,
  updatedAt: 1,
  lastActivityAt: 1,
  firstResponseAt: null,
  resolvedAt: null,
  closedAt: status === 'closed' ? 1 : null,
  rating: null,
})

const render = (status: TicketDto['status']) =>
  mount(StaffPanel, {
    props: { ticket: ticket(status), categories: [], assignees: [] },
    global: { plugins: [i18n] },
  })

describe('StaffPanel', () => {
  it('disables every control on a closed ticket and says why', () => {
    const w = render('closed')
    const selects = w.findAll('select')
    expect(selects).toHaveLength(4)
    for (const s of selects) expect(s.attributes('disabled')).toBeDefined()
    expect(w.find('[data-test="closed-note"]').exists()).toBe(true)
  })

  it('keeps controls enabled on an open ticket', () => {
    const w = render('open')
    for (const s of w.findAll('select')) expect(s.attributes('disabled')).toBeUndefined()
    expect(w.find('[data-test="closed-note"]').exists()).toBe(false)
  })
})
