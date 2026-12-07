# sub2api-ticket

An open-source ticket center that embeds into sub2api via iframe.

> This is an unofficial project and is not affiliated with or endorsed by sub2api.

Upgrading an existing deployment? See [docs/UPGRADING.md](docs/UPGRADING.md) (English / 中文).

## Features

- **Requesters** (inside sub2api): create tickets with a category, priority and images, follow the
  conversation, reopen a resolved ticket and rate the support (1–5 stars and a comment).
- **Agent workspace**: a queue with views (unassigned, mine, waiting, SLA at risk, all), filters
  (status, priority, category, tag, created date) and search over subjects and messages; bulk
  assign, status and tag changes (up to 20 tickets); tags; personal and shared canned replies with
  variables; internal notes; a "someone is viewing / replying" banner; the requester's ticket
  counts and, optionally, their sub2api account details.
- **SLA and automation**: first-response and resolution targets per priority, counted in business
  hours and paused while waiting on the user; SLA warning mail; round-robin or per-category default
  assignment; auto-resolve and auto-close after a configurable number of days.
- **Reports**: statistics (volume, response and resolution times, SLA met, satisfaction, per agent)
  and an audit log of admin and agent actions, both exportable as CSV.
- **Admin**: team and roles, categories, branding (site name, logo, theme color, default language,
  time zone), per-user limits, optional Cloudflare Turnstile on new tickets, agent visibility,
  attachment settings, email settings and templates, and a button that revokes every email link.
- **Runs on** Cloudflare Workers (D1, R2) or Node / Docker (SQLite or PostgreSQL, local disk or
  S3-compatible storage).

## Email notifications

The ticket center can email agents and requesters when a ticket changes (new ticket, replies,
information requested, resolved, assigned). Email is **off by default** and needs no environment
variables: an admin configures it in the app under **Email → Settings**.

- Providers: **SMTP** (TLS / STARTTLS; unencrypted `none` only on Node / Docker for an internal
  relay), **Resend** (API key) and **Cloudflare Email** (Workers paid plan, `send_email` binding
  named `EMAIL`). On Workers SMTP must use port 465 or 587.
- Send a test email from the settings page, edit the Chinese and English templates under
  **Email → Templates**, and watch deliveries (with retry and manual re-send) under
  **Email → Delivery log**.
- Mails link straight to the ticket with a signed code valid for 14 days that opens a restricted
  session for that one ticket. Admins can turn these links off (a pause) or revoke every link sent
  so far with **Revoke all email links**.
- `PUBLIC_URL` must be the address users reach the app at: mail links and unsubscribe links use it.
- On Cloudflare Workers the config needs three cron triggers, `"* * * * *"` (mail),
  `"*/15 * * * *"` (cleanup) and `"*/5 * * * *"` (SLA warnings and automation, since P4); see
  `packages/server/wrangler.jsonc`.

Details, including the Workers setup and how deep links behave: [docs/UPGRADING.md](docs/UPGRADING.md#p2--p3-email-notifications).

## Behind a reverse proxy (Node / Docker)

Set `TRUST_PROXY=1` on Node / Docker only when the app is reachable _solely_ through a reverse proxy
that appends the client address to `X-Forwarded-For` (for example nginx
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). Without it every client behind the
proxy shares one rate-limit bucket on the public endpoints (email links, unsubscribe).

- Leave it unset when clients connect directly. Otherwise they can choose their own rate-limit
  bucket.
- On Cloudflare Workers it is ignored.
