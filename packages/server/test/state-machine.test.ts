import type { TicketStatus } from '@sub2api-ticket/shared'
import { describe, expect, test } from 'vitest'
import { type TicketEvent, transition } from '../src/domain/state-machine'
import { AppError } from '../src/errors'

type Case = [string, TicketStatus, TicketEvent, boolean, TicketStatus | 'ERR']

const cases: Case[] = [
  ['user_reply on open stays', 'open', { type: 'user_reply' }, false, 'open'],
  ['user_reply on in_progress stays', 'in_progress', { type: 'user_reply' }, true, 'in_progress'],
  [
    'user_reply waiting_user, assigned',
    'waiting_user',
    { type: 'user_reply' },
    true,
    'in_progress',
  ],
  ['user_reply waiting_user, unassigned', 'waiting_user', { type: 'user_reply' }, false, 'open'],
  ['user_reply resolved, assigned', 'resolved', { type: 'user_reply' }, true, 'in_progress'],
  ['user_reply resolved, unassigned', 'resolved', { type: 'user_reply' }, false, 'open'],
  ['agent_reply open -> in_progress', 'open', { type: 'agent_reply' }, false, 'in_progress'],
  ['agent_reply in_progress stays', 'in_progress', { type: 'agent_reply' }, true, 'in_progress'],
  ['agent_reply waiting_user stays', 'waiting_user', { type: 'agent_reply' }, true, 'waiting_user'],
  [
    'agent_reply with setStatus waiting_user',
    'in_progress',
    { type: 'agent_reply', setStatus: 'waiting_user' },
    true,
    'waiting_user',
  ],
  [
    'agent_reply with setStatus resolved from open',
    'open',
    { type: 'agent_reply', setStatus: 'resolved' },
    false,
    'resolved',
  ],
  [
    'agent_set_status any -> any',
    'resolved',
    { type: 'agent_set_status', to: 'open' },
    false,
    'open',
  ],
  [
    'agent_set_status to closed',
    'open',
    { type: 'agent_set_status', to: 'closed' },
    false,
    'closed',
  ],
  [
    'agent_set_status same status illegal',
    'open',
    { type: 'agent_set_status', to: 'open' },
    false,
    'ERR',
  ],
  ['user_close from open', 'open', { type: 'user_close' }, false, 'closed'],
  ['user_close from resolved', 'resolved', { type: 'user_close' }, true, 'closed'],
  ['user_reopen resolved, assigned', 'resolved', { type: 'user_reopen' }, true, 'in_progress'],
  ['user_reopen resolved, unassigned', 'resolved', { type: 'user_reopen' }, false, 'open'],
  ['user_reopen rejects open', 'open', { type: 'user_reopen' }, false, 'ERR'],
  ['user_reopen rejects in_progress', 'in_progress', { type: 'user_reopen' }, true, 'ERR'],
  ['user_reopen rejects waiting_user', 'waiting_user', { type: 'user_reopen' }, true, 'ERR'],
  ['closed rejects user_reply', 'closed', { type: 'user_reply' }, true, 'ERR'],
  ['closed rejects agent_reply', 'closed', { type: 'agent_reply' }, true, 'ERR'],
  [
    'closed rejects agent_reply setStatus',
    'closed',
    { type: 'agent_reply', setStatus: 'in_progress' },
    true,
    'ERR',
  ],
  [
    'closed rejects agent_set_status',
    'closed',
    { type: 'agent_set_status', to: 'open' },
    true,
    'ERR',
  ],
  ['closed rejects user_close', 'closed', { type: 'user_close' }, true, 'ERR'],
  ['closed rejects user_reopen', 'closed', { type: 'user_reopen' }, true, 'ERR'],
]

describe('transition', () => {
  test.each(cases)('%s', (_name, current, ev, hasAssignee, expected) => {
    if (expected === 'ERR') {
      try {
        transition(current, ev, hasAssignee)
        expect.unreachable()
      } catch (e) {
        expect(e).toBeInstanceOf(AppError)
        expect(e).toMatchObject({ status: 409, code: 'INVALID_TRANSITION' })
      }
    } else {
      expect(transition(current, ev, hasAssignee)).toBe(expected)
    }
  })
})
