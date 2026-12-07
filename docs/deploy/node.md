# Run on Node.js

[中文](../zh-CN/deploy/node.md) · sub2api-ticket is not an official sub2api project.

Run the app directly on a server, with SQLite or PostgreSQL and local disk or S3-compatible
storage. Docker is simpler for most people ([Docker](docker.md)); this page is for hosts where you
prefer a systemd service.

## Requirements

- **Node.js 22 or later** (24 is what CI and the Docker image use).
- `corepack` (ships with Node) for pnpm; the pnpm version comes from `package.json`.
- A C/C++ toolchain (`python3`, `make`, `g++`) in case `better-sqlite3` has no prebuilt binary for
  your platform.
- PostgreSQL if you do not use SQLite (CI tests against PostgreSQL 17).

## Build from source

```sh
sudo mkdir -p /opt/sub2api-ticket && sudo chown "$USER" /opt/sub2api-ticket
git clone https://github.com/zmq175/sub2api-ticket.git /opt/sub2api-ticket
cd /opt/sub2api-ticket
git checkout v0.1.0            # a release tag (from v0.1.0); omit to run main
corepack enable
pnpm install --frozen-lockfile
pnpm --filter @sub2api-ticket/web build
pnpm --filter @sub2api-ticket/server build
```

This produces `packages/web/dist` (the web app), `packages/server/dist/node.js` (the server) and
`packages/server/dist/cli.js` (the backup command line). The server finds the migrations in
`packages/server/migrations` and runs them at every start.

## Configure

Put the environment in a file readable only by root and the service, for example
`/etc/sub2api-ticket/env` (`chmod 600`):

```sh
SUB2API_BASE_URL=https://sub2api.example.com
PUBLIC_URL=https://tickets.example.com
APP_SECRET=REPLACE_WITH_openssl_rand_hex_32
DB_DRIVER=sqlite
SQLITE_PATH=/var/lib/sub2api-ticket/tickets.db
STORAGE_DRIVER=local
STORAGE_DIR=/var/lib/sub2api-ticket/attachments
TRUST_PROXY=1
# PostgreSQL instead:
# DB_DRIVER=postgres
# DATABASE_URL=postgres://sub2api_ticket:PASSWORD@127.0.0.1:5432/sub2api_ticket
```

Keep a copy of `APP_SECRET` in a password manager
([why](../backup-restore.md#save-app_secret-now)). All variables:
[configuration](../configuration.md). URL-encode special characters of a PostgreSQL password in
`DATABASE_URL`.

Keep `STORAGE_DRIVER=local` even though the server defaults to it: the backup command line reads
the same file and has no default, so without the line it cannot reach the attachment files (a
restore of an archive with attachments then stops with exit code 1).

## systemd

```ini
# /etc/systemd/system/sub2api-ticket.service
[Unit]
Description=sub2api-ticket
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=sub2api-ticket
Group=sub2api-ticket
WorkingDirectory=/opt/sub2api-ticket/packages/server
EnvironmentFile=/etc/sub2api-ticket/env
Environment=NODE_ENV=production
Environment=WEB_DIST=/opt/sub2api-ticket/packages/web/dist
ExecStart=/usr/bin/node dist/node.js
Restart=on-failure
TimeoutStopSec=20
# Creates /var/lib/sub2api-ticket owned by the service user.
StateDirectory=sub2api-ticket
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```sh
sudo useradd --system --home /var/lib/sub2api-ticket --shell /usr/sbin/nologin sub2api-ticket
sudo systemctl daemon-reload
sudo systemctl enable --now sub2api-ticket
curl -s http://127.0.0.1:8080/healthz
journalctl -u sub2api-ticket -f          # JSON log lines
```

## Reverse proxy

Put nginx (or another proxy) with TLS in front, and set `TRUST_PROXY=1` as above. The app listens on
all interfaces on `PORT` (8080): **block that port from outside** with your firewall, so that the
proxy is the only way in. Otherwise clients could send their own `X-Forwarded-For`
([why](../configuration.md#behind-a-reverse-proxy-trust_proxy)).

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name tickets.example.com;
    # ssl_certificate / ssl_certificate_key ...

    # At least "Attachments → Max size per image (MB)" (default 10 MB, at most 25 MB).
    client_max_body_size 26m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

- **`client_max_body_size`**: without it nginx rejects uploads over 1 MB with `413`.
- **`X-Forwarded-For`**: `$proxy_add_x_forwarded_for` appends the client address; the app takes the
  rightmost one.
- **Do not add `X-Frame-Options`** or a `Content-Security-Policy` at the proxy: the app sends a CSP
  whose `frame-ancestors` allows exactly your sub2api, and an extra header would stop sub2api from
  embedding it.
- Pass `POST /unsubscribe` through unchanged (mail clients use it for one-click unsubscribe).
- Add the rate limit for `/api/auth/exchange` from
  [configuration](../configuration.md#rate-limit-the-sign-in-exchange).

## Backups

The in-app backups (**Settings → Backups**) are written to `STORAGE_DIR/backups/` or the S3 bucket. The
command line restores them:

```sh
# Run the CLI as the service user with the service's environment (the env file is readable only by
# root; the database and attachments under /var/lib/sub2api-ticket belong to sub2api-ticket).
ticket_cli() {
  sudo systemd-run --uid=sub2api-ticket --gid=sub2api-ticket \
    -p EnvironmentFile=/etc/sub2api-ticket/env \
    -p WorkingDirectory=/opt/sub2api-ticket/packages/server \
    --wait --pty /usr/bin/node dist/cli.js "$@"
}
ticket_cli --help
ticket_cli backup --out /var/lib/sub2api-ticket/manual-backup.tar.gz
```

Files the CLI reads or writes must be accessible to `sub2api-ticket` (for example under
`/var/lib/sub2api-ticket`). See [backup and restore](../backup-restore.md#node) for a restore.

Also back up the SQLite file (or run
`pg_dump`) and the attachment directory with your usual tools.

## Upgrading

1. Read [UPGRADING](../UPGRADING.md) for the new version, and make a backup.
2. Build the new version and restart:

   ```sh
   cd /opt/sub2api-ticket
   git fetch --tags && git checkout vX.Y.Z
   pnpm install --frozen-lockfile
   pnpm --filter @sub2api-ticket/web build
   pnpm --filter @sub2api-ticket/server build
   sudo systemctl restart sub2api-ticket
   ```

3. Migrations run at start; check `journalctl -u sub2api-ticket` and `/healthz`.
