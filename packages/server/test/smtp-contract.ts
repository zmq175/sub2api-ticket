// Real-server contract: runs in the CI `smtp` job against Mailpit
// (`vitest run test/smtp-contract.ts` with TEST_SMTP_HOST / TEST_SMTP_PORT / TEST_MAILPIT_URL).
// Skipped everywhere else.
import { describe, expect, test } from 'vitest'
import { buildMime } from '../src/mail/message'
import { smtpSend } from '../src/mail/smtp'
import { connectNode } from '../src/mail/socket-node'

const e = process.env

interface MailpitSummary {
  ID: string
  MessageID: string
  Subject: string
  From: { Name: string; Address: string }
  To: { Name: string; Address: string }[]
}

describe.skipIf(!e.TEST_SMTP_HOST)('smtp contract (Mailpit)', { timeout: 30_000 }, () => {
  const api = (e.TEST_MAILPIT_URL ?? 'http://localhost:8025').replace(/\/$/, '')

  test('delivers a UTF-8 multipart message that a real server decodes', async () => {
    const tag = crypto.randomUUID()
    const subject = `工单 #42 有新回复 🎉 ${tag}`
    const raw = buildMime(
      {
        from: { name: '工单中心 "Support"', address: 'help@tickets.example.com' },
        to: 'user@example.org',
        replyTo: 'support@tickets.example.com',
        subject,
        text: `你好，\n.这一行以点开头\n${tag}`,
        html: `<p>你好 <b>${tag}</b></p>`,
        messageId: `<${tag}@tickets.example.com>`,
        headers: {
          'In-Reply-To': '<ticket-1@tickets.example.com>',
          References: '<ticket-1@tickets.example.com>',
        },
      },
      new Date(),
    )
    const res = await smtpSend(
      connectNode,
      {
        host: e.TEST_SMTP_HOST ?? '',
        port: Number(e.TEST_SMTP_PORT ?? 1025),
        secure: 'none',
        // Mailpit runs with --smtp-auth-accept-any --smtp-auth-allow-insecure.
        username: 'ci-user',
        password: 'ci-password',
        heloName: 'tickets.example.com',
      },
      { from: 'help@tickets.example.com', to: 'user@example.org' },
      raw,
      { timeoutMs: 10_000 },
    )
    expect(res.response).toMatch(/^250\b/)

    let found: MailpitSummary | undefined
    for (let i = 0; i < 50 && !found; i++) {
      const r = await fetch(`${api}/api/v1/messages?limit=50`)
      expect(r.ok).toBe(true)
      const body = (await r.json()) as { messages: MailpitSummary[] }
      found = body.messages.find((m) => m.Subject.includes(tag))
      if (!found) await new Promise((res) => setTimeout(res, 100))
    }
    if (!found) throw new Error('message did not arrive in Mailpit')
    expect(found.Subject).toBe(subject)
    expect(found.From).toEqual({ Name: '工单中心 "Support"', Address: 'help@tickets.example.com' })
    expect(found.To.map((t) => t.Address)).toEqual(['user@example.org'])
    expect(found.MessageID).toContain(tag)

    const full = (await (await fetch(`${api}/api/v1/message/${found.ID}`)).json()) as {
      Text: string
      HTML: string
    }
    expect(full.Text).toContain('.这一行以点开头')
    expect(full.Text).toContain(tag)
    expect(full.HTML).toContain(`<b>${tag}</b>`)
  })
})
