# Configuration

[中文](zh-CN/configuration.md) · sub2api-ticket is not an official sub2api project.

Only a handful of settings are environment variables: the address of your sub2api, this app's own
address, the secret and the database and storage connections. Everything else (email, SLA,
branding, limits, backups, retention) is configured in the app by an admin.

## Environment variables

Boolean variables accept `true` / `false` / `1` / `0` in any letter case. An empty value means the
default.

| Variable | Required | Default | Runtime | Purpose |
| --- | --- | --- | --- | --- |
| `SUB2API_BASE_URL` | yes | – | all | Base URL of your sub2api, for example `https://sub2api.example.com`. The server checks sign-in tokens only against this address (never against anything in a request), and it is the only origin allowed to embed the app (`frame-ancestors`). |
| `PUBLIC_URL` | yes | – | all | The address users reach this app at, for example `https://tickets.example.com`. Links in mail, unsubscribe links and the host part of `Message-ID` use it. |
| `APP_SECRET` | yes | – | all | At least 32 random characters (`openssl rand -hex 32`). Signs sessions, email links, image URLs and backup download links, and encrypts the stored SMTP password, Resend API key, Turnstile secret key and sub2api admin API key. **Keep a copy in a password manager**: a backup can only be restored with its secrets under the same `APP_SECRET` (see [backup and restore](backup-restore.md#app_secret-and---drop-secrets)). |
| `DB_DRIVER` | yes (Node) | `sqlite` in the Docker image | Node | `sqlite` or `postgres`. Workers always use D1 (`d1`, set by the Worker itself). |
| `SQLITE_PATH` | no | `./data/tickets.db` (`/data/tickets.db` in the image) | Node | SQLite database file. |
| `DATABASE_URL` | with `postgres` | – | Node | `postgres://user:password@host:5432/dbname`. URL-encode special characters in the password (see [Docker](deploy/docker.md#postgresql)). |
| `STORAGE_DRIVER` | no | `local` | Node | `local` or `s3`. Workers always use R2 (`r2`, through the `ATTACHMENTS` binding). |
| `STORAGE_DIR` | no | `./data/attachments` (`/data/attachments` in the image) | Node | Directory of the `local` driver: attachments under `att/`, in-app backups under `backups/`. |
| `S3_ENDPOINT` | with `s3` | – | Node | S3 API endpoint, for example `https://<account-id>.r2.cloudflarestorage.com` or `https://oss-cn-hangzhou.aliyuncs.com`. |
| `S3_BUCKET` | with `s3` | – | Node | Bucket name. The bucket must be private. |
| `S3_ACCESS_KEY_ID` | with `s3` | – | Node | Access key. Needs object get / put / delete and `s3:ListBucket` (or bucket-level HEAD: `/healthz` checks the bucket). |
| `S3_SECRET_ACCESS_KEY` | with `s3` | – | Node | Secret key. |
| `S3_REGION` | no | `auto` | Node | `auto` is for Cloudflare R2 only. AWS and Alibaba Cloud OSS need the real region (`us-east-1`, `oss-cn-hangzhou`). |
| `S3_FORCE_PATH_STYLE` | no | `true` | Node | MinIO and R2: `true`. Alibaba Cloud OSS: `false`. |
| `PORT` | no | `8080` | Node | HTTP port. |
| `BOOTSTRAP_ADMIN_EMAILS` | no | empty | all | Comma-separated emails that are always admins here. Read [who is an admin](#who-is-an-admin) first. |
| `TRUST_PROXY` | no | `false` | Node | Use the client address from `X-Forwarded-For`. Only behind a reverse proxy: see [below](#behind-a-reverse-proxy-trust_proxy). Ignored on Workers. |
| `LOG_LEVEL` | no | `info` | all | `debug`, `info`, `warn` or `error`. Logs are JSON lines with tokens and secrets redacted. |
| `WORKERS_PLAN` | no | `free` | Workers | `free` or `paid`, your Workers plan. `paid`: a backup runs through in one cron invocation (instead of one small step every 5 minutes) and starts as soon as an admin creates it. Leave `free` on the Free plan, whose limits a full run would exceed. |
| `SCHEDULER_INTERVAL_MS` | no | `60000` | Node | Tick of the in-process scheduler. Leave the default: other values are for tests. Workers use cron triggers instead. |

`WEB_DIST` (Node, default `./web`, `/app/web` in the image) points the server at the built web app
(`packages/web/dist`). It is read only when the server starts and is not part of the checked
configuration.

**On Cloudflare Workers** only `SUB2API_BASE_URL`, `PUBLIC_URL`, `BOOTSTRAP_ADMIN_EMAILS` (vars),
`APP_SECRET` (a secret) and optionally `LOG_LEVEL` and `WORKERS_PLAN` are read. The database, storage and Cloudflare
Email come from the `DB`, `ATTACHMENTS` and `EMAIL` bindings in `wrangler.jsonc`; see
[Cloudflare](deploy/cloudflare.md).

The backup command line and the Cloudflare backup scripts use the same variables (only those each
command needs) plus a few of their own; they are listed in
[backup and restore](backup-restore.md#environment-per-command).

## First run

1. **Open the app from sub2api.** Add the menu item first ([sub2api menu](sub2api-menu.md)). The
   app has no login page: users arrive from sub2api with a token that is exchanged for a 12-hour
   session.
2. **Admins.** See [who is an admin](#who-is-an-admin). Then add your agents under **Team**.
3. **Categories.** Migration `0002_default_category` creates one category, "General / 一般问题". Rename it or add
   more under **Categories**.
4. **General settings.** Set the site name, logo, theme color, default language and, before you
   set up business hours, the time zone under **Settings → General**.
5. **Email.** Email is off until an admin turns it on under **Settings → Email settings** (SMTP, Resend or,
   on Workers, Cloudflare Email). Send a test mail from that page. Details:
   [UPGRADING: turning email on](UPGRADING.md#turning-email-on).
6. **Backups.** Scheduled backups are on by default (daily at 03:00 in the general time zone). A
   scheduled backup starts only within 2 hours after that time, so on the day you deploy later
   than that the first one runs the next day. Check **Settings → Backups**, and keep your `APP_SECRET`
   somewhere safe: [backup and restore](backup-restore.md).

### Who is an admin

- **sub2api admins are admins here automatically.** The role is taken from sub2api at every
  sign-in, so a change in sub2api applies at the user's next visit (sessions last at most 12 hours).
- **Everyone else is added under Team** by an admin, as agent or admin. Prefer the **sub2api user
  ID** over the email: the member is linked to that sub2api account on their first visit.
- **`BOOTSTRAP_ADMIN_EMAILS`** makes the listed emails admins whatever their sub2api role. List
  **only addresses that sub2api has verified**: the match is on the email in the sub2api profile,
  so if your sub2api lets people register without verifying their email, anyone who registers
  with a listed address becomes an admin here. Leave it empty when a sub2api admin can set up the
  team.

## Behind a reverse proxy (`TRUST_PROXY`)

Per-IP rate limits (the email link and unsubscribe endpoints, which need no login) are keyed on
the client address. On Node / Docker the app sees the address of whatever connects to it:

- **Behind a reverse proxy, set `TRUST_PROXY=1`**, but only when the app is reachable _solely_
  through a proxy that appends the client address to `X-Forwarded-For` (nginx:
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). The app then takes the rightmost
  hop. Without it, every client behind the proxy shares one rate-limit bucket.
- **Leave it unset when clients connect directly.** Otherwise they can pick their own rate-limit
  bucket by sending the header themselves.
- On Cloudflare Workers it is ignored: the address comes from Cloudflare.

The proxy must also pass `POST /unsubscribe` (one-click unsubscribe, RFC 8058) and allow request
bodies as large as the image size limit; see [Node](deploy/node.md#reverse-proxy).

## Rate-limit the sign-in exchange

`POST /api/auth/exchange` (sub2api token → session) has **no per-IP rate limit** in the app. Each
call makes one request to sub2api's `/api/v1/user/profile`, so a flood of bogus tokens becomes a
flood of requests to your sub2api. Add a limit in front of the app:

- **nginx:**

  ```nginx
  limit_req_zone $binary_remote_addr zone=exchange:10m rate=30r/m;
  location = /api/auth/exchange {
      limit_req zone=exchange burst=10 nodelay;
      proxy_pass http://127.0.0.1:8080;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
  ```

- **Cloudflare** (custom domain): **Security → WAF → Rate limiting rules**, match
  `http.request.uri.path eq "/api/auth/exchange"` and method `POST`, for example 30 requests per
  minute per IP, action Block. Requests to a `workers.dev` address do not pass through your zone's
  WAF, so use a custom domain if you want this rule.

A normal user calls it once per page load of the embedded app.

## Email

Email is configured in the app, not in the environment:

- Providers: **SMTP** (TLS or STARTTLS; unencrypted `none` only on Node / Docker for an internal
  relay), **Resend** and **Cloudflare Email** (Workers paid plan, `send_email` binding named
  `EMAIL`). On Workers SMTP must use port 465 or 587.
- Templates (Chinese and English) are under **Settings → Templates**, deliveries with retry and
  re-send under **Settings → Delivery log**. The delivery log is cleaned up after 90 days by default
  (**Settings → Retention**).
- `/healthz` reports `email: disabled | ok | failing`; point your monitoring at it.

How it behaves in detail, including deep links in mail and revoking them:
[UPGRADING: P2 → P3](UPGRADING.md#p2--p3-email-notifications) and
[revoking email links](UPGRADING.md#revoking-email-links-replaces-rotating-app_secret).
