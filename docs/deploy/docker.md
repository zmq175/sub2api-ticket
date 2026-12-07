# Deploy with Docker

[中文](../zh-CN/deploy/docker.md) · sub2api-ticket is not an official sub2api project.

Two compose files are in the repository root:

| File | Database | Attachments and backups |
| --- | --- | --- |
| `docker-compose.yml` | SQLite in the `tickets-data` volume | the same volume (or S3) |
| `docker-compose.postgres.yml` | PostgreSQL 17 (its own container, or sub2api's server) | the `tickets-data` volume (or S3) |

The app listens on port 8080 and runs database migrations every time it starts.

## Image

Release images are published to GHCR **from v0.1.0 on**: `ghcr.io/zmq175/sub2api-ticket`, for
`linux/amd64` and `linux/arm64`, tagged `X.Y.Z`, `X.Y` and `latest`. **Until v0.1.0 is released,
build from source with `docker compose up --build`**; the compose files keep `build: .` for that.

Pin the version in `.env` so an upgrade is a decision, not a side effect of `docker compose pull`:

```sh
TICKET_VERSION=0.1.0
```

Without it the compose files use `latest`.

## Quick start (SQLite)

```sh
git clone https://github.com/zmq175/sub2api-ticket.git
cd sub2api-ticket
cat > .env <<'EOF'
SUB2API_BASE_URL=https://sub2api.example.com
PUBLIC_URL=https://tickets.example.com
APP_SECRET=REPLACE_WITH_openssl_rand_hex_32
BOOTSTRAP_ADMIN_EMAILS=
TICKET_VERSION=0.1.0
EOF
```

Then start it, one of the two:

- **With a release image** (from v0.1.0):

  ```sh
  docker compose up -d
  ```

- **Until v0.1.0 is released, or to build from source:**

  ```sh
  docker compose up -d --build
  ```

Check that it runs: `curl -s http://localhost:8080/healthz`.

- `APP_SECRET`: generate with `openssl rand -hex 32` and **keep a copy in a password manager**:
  restoring a backup with its secrets needs the same value
  ([backup and restore](../backup-restore.md#save-app_secret-now)).
- All variables: [configuration](../configuration.md). Then put a reverse proxy with TLS in front
  ([Node: reverse proxy](node.md#reverse-proxy); set `TRUST_PROXY=1` as described there) and add the
  [sub2api menu](../sub2api-menu.md).

## PostgreSQL

```sh
echo 'POSTGRES_PASSWORD=REPLACE_WITH_openssl_rand_hex_24' >> .env
docker compose -f docker-compose.postgres.yml up -d
```

**The password goes into a connection URL.** The compose file builds
`DATABASE_URL=postgres://tickets:${POSTGRES_PASSWORD}@db:5432/tickets`, so characters such as `@`,
`:`, `/`, `#`, `?` or `%` in the password break it. Either:

- use a password without them (`openssl rand -hex 24` gives only `0-9a-f`); or
- replace the `DATABASE_URL` line of the compose file with `DATABASE_URL: ${DATABASE_URL}` and set
  `DATABASE_URL` in `.env` with the password URL-encoded, for example
  `node -e 'console.log(encodeURIComponent(process.argv[1]))' 'p@ss:w/rd'` gives `p%40ss%3Aw%2Frd`.

### Reusing sub2api's PostgreSQL

You can use the PostgreSQL server sub2api already runs, but **always in a separate database**, so
the app's tables never mix with sub2api's and its migrations never touch sub2api's data:

```sql
CREATE ROLE sub2api_ticket LOGIN PASSWORD 'REPLACE_ME';
CREATE DATABASE sub2api_ticket OWNER sub2api_ticket;
```

Then, in `docker-compose.postgres.yml`, delete the `db` service, the `depends_on` block and the
`pgdata` volume, and set
`DATABASE_URL: postgres://sub2api_ticket:<password>@<postgres-host>:5432/sub2api_ticket`. The app
container must be able to reach that host (for example the same Docker network as sub2api's
database). Back up this database separately from sub2api's.

## S3-compatible storage (S3, R2, OSS, MinIO)

By default attachments and in-app backups are stored on the local disk under `/data` (the
`tickets-data` volume). To use an object store, uncomment the `STORAGE_DRIVER` / `S3_*` block in
the compose file and set the `S3_*` values in `.env`, for example:

```ini
S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
S3_BUCKET=sub2api-ticket-attachments
S3_REGION=auto
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
S3_FORCE_PATH_STYLE=true
```

Every `S3_*` line in the compose file reads its value from `.env`. `S3_ENDPOINT`, `S3_BUCKET`,
`S3_REGION` and `S3_FORCE_PATH_STYLE` fall back to the default written after `:-` when `.env` does
not set them; the endpoint default `https://s3.example.com` is only a placeholder, so always set
`S3_ENDPOINT`. The bucket **must be private**: images are only served through signed URLs, and
backups are stored there under `backups/`.

| Provider | `S3_ENDPOINT` | `S3_REGION` | `S3_FORCE_PATH_STYLE` |
| --- | --- | --- | --- |
| Cloudflare R2 | `https://<account-id>.r2.cloudflarestorage.com` | `auto` | `true` |
| Alibaba Cloud OSS | `https://oss-cn-hangzhou.aliyuncs.com` | `oss-cn-hangzhou` | `false` |
| AWS S3 | `https://s3.us-east-1.amazonaws.com` | `us-east-1` | `true` |
| MinIO | `https://minio.example.com` | `us-east-1` (or your MinIO region) | `true` |

The key needs object get / put / delete and `s3:ListBucket` (or bucket-level HEAD): `/healthz`
checks the bucket. Turn on versioning or replication for the bucket:
[backup and restore](../backup-restore.md#versioning-and-replication-for-attachment-storage).

Switching an existing installation from local disk to S3 does not move the files: copy everything
under `/data/attachments/` (keys `att/…` and `backups/…`) into the bucket with the same keys first.

## Backups

- **In the app**: **Settings → Backups**, daily by default. With local storage they are in the same
  volume as the database: download them regularly to somewhere else.
  [Backup and restore](../backup-restore.md) has the details and the restore command:

  ```sh
  docker compose run --rm app sub2api-ticket --help
  ```

- **The whole volume** (SQLite database and local attachments). Stop the app for a consistent copy:

  ```sh
  docker compose stop app
  docker run --rm -v sub2api-ticket_tickets-data:/data -v "$PWD":/backup busybox \
    tar czf /backup/tickets-data-$(date +%F).tgz -C /data .
  docker compose start app
  ```

  The volume is named `<project>_tickets-data` (see `docker volume ls`). To restore, extract the
  file into an empty volume the same way (`tar xzf`).
- **PostgreSQL setup**: back up the database with `pg_dump`
  ([what the platforms offer](../backup-restore.md#what-the-platforms-offer)) **and** the
  `tickets-data` volume, which holds local attachments and in-app backups.

## Upgrading

1. Read [UPGRADING](../UPGRADING.md) for the new version, and make a backup.
2. Change `TICKET_VERSION` in `.env` to the new version, then:

   ```sh
   docker compose pull
   docker compose up -d
   ```

   Building from source instead: `git fetch --tags && git checkout vX.Y.Z`, then
   `docker compose up -d --build`.
3. Migrations run when the container starts; check `docker compose logs app` and `/healthz`.

Use the same `-f docker-compose.postgres.yml` for every command with the PostgreSQL setup.
