// Minimal stand-in for sub2api: profile endpoint + a custom-menu page that embeds the ticket app
// exactly like sub2api's `buildEmbeddedUrl` (user_id, token, theme, lang, ui_mode, src_host, src_url).
import { serve } from '@hono/node-server'
import { Hono } from 'hono'

const PORT = Number(process.env.MOCK_PORT ?? 4100)
const TICKET_URL = process.env.TICKET_URL ?? 'http://localhost:4101'

export const USERS: Record<string, { id: number; email: string; username: string; role: string }> =
  {
    'user-token': { id: 101, email: 'user@e2e.test', username: 'alice', role: 'user' },
    'user2-token': { id: 103, email: 'user2@e2e.test', username: 'carol', role: 'user' },
    // Role is plain "user" in sub2api; admin comes from BOOTSTRAP_ADMIN_EMAILS.
    'admin-token': { id: 100, email: 'admin@e2e.test', username: 'root', role: 'user' },
    // Pre-added by the admin with different email casing; must bind case-insensitively.
    'agent-token': { id: 102, email: 'Agent@E2E.test', username: 'bob', role: 'user' },
    // Second agent (workspace.spec.ts): round robin, presence.
    'agent2-token': { id: 104, email: 'agent2@e2e.test', username: 'dave', role: 'user' },
  }

const app = new Hono()

app.get('/api/v1/user/profile', (c) => {
  const token = c.req.header('authorization')?.replace(/^Bearer /, '') ?? ''
  const u = USERS[token]
  if (!u) return c.json({ code: 401, message: 'unauthorized' }, 401)
  return c.json({ code: 0, message: 'success', data: { ...u, status: 'active' } })
})

app.get('/custom/:id', (c) => {
  const as = c.req.query('as') ?? ''
  const u = USERS[as]
  const origin = new URL(c.req.url).origin
  const q = new URLSearchParams({
    user_id: String(u?.id ?? ''),
    token: as,
    theme: c.req.query('theme') ?? 'light',
    lang: c.req.query('lang') ?? 'zh',
    ui_mode: 'embedded',
    src_host: origin,
    src_url: c.req.url,
  })
  const src = `${TICKET_URL}/?${q.toString()}`
  return c.html(
    `<!doctype html><html><body style="margin:0"><iframe id="ticket" title="tickets" src="${src.replace(/&/g, '&amp;')}" style="border:0;width:100%;height:100vh"></iframe></body></html>`,
  )
})

serve({ fetch: app.fetch, port: PORT }, () => {
  console.log(`mock sub2api on :${PORT}`)
})
