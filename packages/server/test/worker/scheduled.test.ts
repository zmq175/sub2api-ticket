import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'
import worker from '../../src/runtime/worker'

const workerEnv = {
  ...env,
  SUB2API_BASE_URL: 'https://sub2api.test',
  PUBLIC_URL: 'https://tickets.test',
  APP_SECRET: 'x'.repeat(40),
}

describe('worker scheduled()', () => {
  test('purges a 49h-old orphan attachment from D1 and R2', async () => {
    const now = Date.now()
    await env.DB.prepare(
      'INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    )
      .bind('u1', 1, 'u@x.com', 'u', 'user', 'active', now, now)
      .run()
    const id = '0190a000-0000-7000-8000-000000000001'
    const key = `att/2026/01/${id}`
    await env.ATTACHMENTS.put(key, new Uint8Array([1, 2, 3]))
    await env.DB.prepare(
      'INSERT INTO attachments (id, uploader_id, storage_key, mime, size, created_at) VALUES (?,?,?,?,?,?)',
    )
      .bind(id, 'u1', key, 'image/png', 3, now - 49 * 3600 * 1000)
      .run()
    await env.DB.prepare(
      'INSERT INTO rate_limits (key, window_start, count) VALUES (?,?,?), (?,?,?)',
    )
      .bind('stale', now - 25 * 3600 * 1000, 1, 'live', now - 1000, 1)
      .run()

    const ctx = createExecutionContext()
    await worker.scheduled(
      // a multiple of 15 minutes: the 15-minute cleanup jobs run on this tick
      createScheduledController({ scheduledTime: 0, cron: '* * * * *' }),
      workerEnv,
      ctx,
    )
    await waitOnExecutionContext(ctx)

    expect(await env.ATTACHMENTS.get(key)).toBeNull()
    expect(
      await env.DB.prepare('SELECT id FROM attachments WHERE id = ?').bind(id).first(),
    ).toBeNull()
    // rate_limits sweep on D1: ended windows go, live ones stay
    const keys = await env.DB.prepare('SELECT key FROM rate_limits ORDER BY key').all<{
      key: string
    }>()
    expect(keys.results.map((r) => r.key)).toContain('live')
    expect(keys.results.map((r) => r.key)).not.toContain('stale')
  })

  test('scheduled delivers a pending mail via fake cloudflare binding', async () => {
    const now = Date.now()
    await env.DB.prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?,?,?)')
      .bind(
        'email',
        JSON.stringify({
          enabled: true,
          provider: 'cloudflare',
          fromName: 'Support',
          fromAddress: 'support@x.com',
          replyTo: '',
          smtp: null,
          resendApiKeySealed: null,
        }),
        now,
      )
      .run()
    const id = '0190a000-0000-7000-8000-0000000000aa'
    await env.DB.prepare(
      `INSERT INTO email_outbox (id, kind, to_email, locale, subject, text_body, html_body,
        headers_json, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
      .bind(
        id,
        'agent_replied',
        'u@x.com',
        'en',
        'Hello from the outbox',
        'text',
        '<p>html</p>',
        JSON.stringify({
          'In-Reply-To': '<ticket-t1@tickets.test>',
          References: '<ticket-t1@tickets.test>',
        }),
        'pending',
        0,
        now - 1000,
        now,
        now,
      )
      .run()

    const sent: { to: string; subject: string; headers: Record<string, string> }[] = []
    const fakeEmail = {
      send: async (m: { to: string; subject: string; headers: Record<string, string> }) => {
        sent.push(m)
        return { messageId: 'cf-msg-1' }
      },
    } as unknown as SendEmail
    const ctx = createExecutionContext()
    await worker.scheduled(
      createScheduledController({ scheduledTime: now, cron: '* * * * *' }),
      { ...workerEnv, EMAIL: fakeEmail },
      ctx,
    )
    await waitOnExecutionContext(ctx)

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      to: 'u@x.com',
      subject: 'Hello from the outbox',
      headers: { References: '<ticket-t1@tickets.test>' },
    })
    const row = await env.DB.prepare(
      'SELECT status, provider_message_id, attempts FROM email_outbox WHERE id = ?',
    )
      .bind(id)
      .first()
    expect(row).toMatchObject({ status: 'sent', provider_message_id: 'cf-msg-1', attempts: 0 })
  })
})
