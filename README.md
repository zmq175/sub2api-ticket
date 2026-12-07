# sub2api-ticket

An open-source support ticket center for [sub2api](https://github.com/Wei-Shaw/sub2api) sites. It
appears inside sub2api as a menu item, signs users in with their sub2api account and gives your
team an agent workspace, email notifications and SLA tracking.

> **sub2api-ticket is not an official sub2api project.** It is not affiliated with or endorsed by
> sub2api or its authors, and it does not change sub2api: it talks to it only over HTTP.

[中文说明](README.zh-CN.md) · [Documentation](#documentation) ·
[Upgrading](docs/UPGRADING.md)

| Requester: my tickets                                                                         | Agent: ticket queue                                    |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| ![The requester's ticket list](docs/images/my-tickets.png)                                    | ![The agent ticket queue](docs/images/agent-queue.png) |
| **Agent: ticket detail**                                                                      | **Admin: backups**                                     |
| ![A ticket with replies, an internal note and the staff panel](docs/images/ticket-detail.png) | ![The backups page](docs/images/backups.png)           |

<sub>Screenshots show demo data.</sub>

## Features

- **Requesters** (inside sub2api): create tickets with a category, priority and images, follow the
  conversation, reopen a resolved ticket and rate the support (1–5 stars and a comment).
- **Agent workspace**: a queue with views (unassigned, mine, waiting, SLA at risk, all), filters
  and search; bulk assign, status and tag changes; tags; personal and shared canned replies;
  internal notes; a "someone is viewing / replying" banner; the requester's ticket counts and,
  optionally, their sub2api account details.
- **SLA and automation**: first-response and resolution targets per priority in business hours,
  SLA warning mail, round-robin or per-category assignment, auto-resolve and auto-close.
- **Email notifications** (off until an admin turns them on): SMTP, Resend or Cloudflare Email;
  Chinese and English templates; a delivery log with retries; signed links that open the one
  ticket; one-click unsubscribe.
- **Reports**: statistics and an audit log, both exportable as CSV.
- **Admin**: team and roles, categories, branding, per-user limits, optional Cloudflare Turnstile,
  agent visibility, attachment and email settings.
- **Backups and retention**: scheduled and manual backups in one portable format, signed admin
  downloads, a restore command line, and retention for delivery records, audit logs and
  attachments of closed tickets.
- **Runs on** Cloudflare Workers (D1, R2) or Node / Docker (SQLite or PostgreSQL, local disk or
  S3-compatible storage), in Chinese and English.

## Quick start

### Docker

```sh
git clone https://github.com/zmq175/sub2api-ticket.git && cd sub2api-ticket
cat > .env <<'EOF'
SUB2API_BASE_URL=https://sub2api.example.com
PUBLIC_URL=https://tickets.example.com
APP_SECRET=REPLACE_WITH_openssl_rand_hex_32
EOF
docker compose up -d --build
```

GHCR images (`ghcr.io/zmq175/sub2api-ticket`, amd64 and arm64) are published from v0.1.0; until
then `docker compose up --build` builds the image from source. With PostgreSQL, S3 storage and a
reverse proxy: [Docker guide](docs/deploy/docker.md).

**Save `APP_SECRET` in a password manager**: restoring a backup with its secrets needs the same
value.

### Cloudflare Workers

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/zmq175/sub2api-ticket)

The button copies this repository into your GitHub or GitLab account, creates the D1 database and
the R2 bucket, and deploys. In the form:

- confirm that the **deploy command reads `pnpm run deploy`** (not `pnpm deploy`, which is a
  different built-in pnpm command and fails);
- fill in `SUB2API_BASE_URL`, `PUBLIC_URL` (the `workers.dev` address if you have no domain yet)
  and `APP_SECRET` (**at least 32 characters, and save a copy**: Cloudflare cannot show it again).

Or deploy manually with wrangler, or from the release bundle: [Cloudflare guide](docs/deploy/cloudflare.md).

### Then

1. Add the menu item in sub2api: [sub2api menu](docs/sub2api-menu.md).
2. First run (admins, categories, email): [configuration](docs/configuration.md#first-run).

## Deployment options

| Option                                                         | Database                                                         | Attachments                    | Email                                    | Scheduled jobs |
| -------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------ | ---------------------------------------- | -------------- |
| Cloudflare Workers (Deploy button, wrangler or release bundle) | D1                                                               | R2                             | SMTP (465/587), Resend, Cloudflare Email | Cron triggers  |
| Docker Compose, light                                          | SQLite (volume)                                                  | local volume                   | SMTP, Resend                             | in process     |
| Docker Compose, standard                                       | PostgreSQL (its own, or sub2api's server in a separate database) | S3-compatible (MinIO, R2, OSS) | SMTP, Resend                             | in process     |
| Node.js ≥ 22                                                   | SQLite or PostgreSQL                                             | local or S3-compatible         | SMTP, Resend                             | in process     |

## Documentation

| Topic                       | English                                        | 中文                                                 |
| --------------------------- | ---------------------------------------------- | ---------------------------------------------------- |
| Configuration and first run | [configuration](docs/configuration.md)         | [配置](docs/zh-CN/configuration.md)                  |
| Cloudflare Workers          | [deploy/cloudflare](docs/deploy/cloudflare.md) | [部署到 Cloudflare](docs/zh-CN/deploy/cloudflare.md) |
| Docker                      | [deploy/docker](docs/deploy/docker.md)         | [用 Docker 部署](docs/zh-CN/deploy/docker.md)        |
| Node.js                     | [deploy/node](docs/deploy/node.md)             | [在 Node.js 上运行](docs/zh-CN/deploy/node.md)       |
| sub2api menu                | [sub2api-menu](docs/sub2api-menu.md)           | [sub2api 菜单](docs/zh-CN/sub2api-menu.md)           |
| Backup and restore          | [backup-restore](docs/backup-restore.md)       | [备份与恢复](docs/zh-CN/backup-restore.md)           |
| Upgrading                   | [UPGRADING](docs/UPGRADING.md)                 | [UPGRADING（中文在各节后）](docs/UPGRADING.md)       |
| Changes                     | [CHANGELOG](CHANGELOG.md)                      | [CHANGELOG](CHANGELOG.md)                            |
| Security                    | [SECURITY](SECURITY.md)                        | [SECURITY](SECURITY.md#中文)                         |
| Contributing                | [CONTRIBUTING](CONTRIBUTING.md)                | [CONTRIBUTING](CONTRIBUTING.md#中文)                 |

## Tested sub2api versions

| Version                     | Status                                                               | How it was checked                                                                                      |
| --------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| v0.2.27                     | Compatible; in production use                                        | Token exchange and the profile endpoint checked against the source; end-to-end tests use a mock sub2api |
| `Wei-Shaw/sub2api@aa5d53fe` | Admin endpoints of the user context panel checked against the source | –                                                                                                       |

Tests against a running sub2api instance are planned for the first release (P6). The integration
lives in one module (`packages/server/src/integrations/sub2api.ts`); if a sub2api version breaks it,
please [open an issue](https://github.com/zmq175/sub2api-ticket/issues).

## License

[MIT](LICENSE). sub2api is licensed under LGPL-3.0; this project does not include or link any of its
code and only calls it over HTTP.
