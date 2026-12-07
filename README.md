# sub2api-ticket

An open-source ticket center that embeds into sub2api via iframe.

> This is an unofficial project and is not affiliated with or endorsed by sub2api.

Upgrading an existing deployment? See [docs/UPGRADING.md](docs/UPGRADING.md) (English / 中文).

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
  session for that one ticket. Admins can turn these links off; that pauses them, and rotating
  `APP_SECRET` revokes them (and requires re-entering the SMTP password / Resend key).
- `PUBLIC_URL` must be the address users reach the app at: mail links and unsubscribe links use it.
- On Cloudflare Workers the config needs two cron triggers, `"* * * * *"` (mail) and
  `"*/15 * * * *"` (cleanup); see `packages/server/wrangler.jsonc`.

Details, including the Workers setup and how deep links behave: [docs/UPGRADING.md](docs/UPGRADING.md#p2--p3-email-notifications).

## Behind a reverse proxy (Node / Docker)

Set `TRUST_PROXY=1` on Node / Docker only when the app is reachable _solely_ through a reverse proxy
that appends the client address to `X-Forwarded-For` (for example nginx
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). Without it every client behind the
proxy shares one rate-limit bucket on the public endpoints (email links, unsubscribe).

- Leave it unset when clients connect directly. Otherwise they can choose their own rate-limit
  bucket.
- On Cloudflare Workers it is ignored.
