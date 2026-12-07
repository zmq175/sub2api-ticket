# Backup and restore

[中文](zh-CN/backup-restore.md) · sub2api-ticket is not an official sub2api project.

This runbook covers the backups the app makes itself, restoring them with the command line, the
Cloudflare scripts, moving between platforms and what the platforms offer on top.

- [What a backup is](#what-a-backup-is)
- [Save `APP_SECRET` now](#save-app_secret-now)
- [Backups in the app](#backups-in-the-app)
- [Cloudflare Free plan](#cloudflare-free-plan)
- [Restore with the command line](#restore-with-the-command-line)
- [Cloudflare: backup and restore scripts](#cloudflare-backup-and-restore-scripts)
- [Moving between platforms](#moving-between-platforms)
- [`APP_SECRET` and `--drop-secrets`](#app_secret-and---drop-secrets)
- [What the platforms offer](#what-the-platforms-offer)
- [Versioning and replication for attachment storage](#versioning-and-replication-for-attachment-storage)
- [Restore drill](#restore-drill)

## What a backup is

A backup is one `.tar.gz` file, the same on every runtime (Workers, Docker, Node; D1, SQLite,
PostgreSQL), so it restores anywhere:

- `manifest.json`: app version, schema version, time and whether attachments are included;
- one set of JSON Lines files per table: users, team, categories, tags, canned replies, email
  templates, notification preferences, tickets, messages, attachment records, ticket tags,
  notifications, the email delivery log, the audit log and **all settings**;
- optionally the attachment files themselves;
- `summary.json`: row counts per table.

Not included: rate-limit counters, "someone is viewing" markers and the list of backups. An
attachment record whose storage key is not a valid attachment key (possible only after editing the
database by hand) is left out together with its file; `summary.json` counts such records as
`attachments.skipped`.

**A backup holds personal data and sealed secrets.** It has every ticket, message and user email,
and the stored SMTP password, Resend API key, Turnstile secret key and sub2api admin API key,
encrypted with a key derived from `APP_SECRET`. Backups are **not** protected by a passphrase.
What protects them:

- they are stored in the same private bucket (or local directory) as the attachments, under
  `backups/`;
- only admins can list, create, delete or download them;
- a download goes through a link that is valid for 5 minutes, bound to the backup and to the admin
  who asked for it, and checked again when used (an admin demoted in between gets `403`).

Once downloaded, a backup is as sensitive as the database: keep it on encrypted storage and delete
copies you no longer need.

**Do not repack a backup.** Keep the file exactly as downloaded. Extracting it and packing it again
with `tar` (GNU format is the default on many systems) produces an archive the restore refuses as
corrupt. To look inside, list it (`tar tzf file.tar.gz`) instead.

## Save `APP_SECRET` now

The sealed secrets in a backup open only with the `APP_SECRET` the backup was made with. A restore
with a different `APP_SECRET` is refused unless you add `--drop-secrets`, which restores everything
except those secrets (see [below](#app_secret-and---drop-secrets)).

- **Every deployment:** copy `APP_SECRET` into a password manager when you deploy.
- **Cloudflare Workers / Deploy button:** `APP_SECRET` is a secret: the dashboard cannot show it
  again. If you did not save it, you cannot get it back.
- **Docker / Node:** it is in your `.env` or environment file. Back that file up separately from
  the backups (not next to them).

## Backups in the app

Admins find backups under **Settings → Backups**. The page needs no setup: scheduled backups are on by
default.

### Schedule and how many are kept

- **Back up every day** (default on) at **Time of day** (default `03:00`), in the time zone of
  **Settings → General**. The scheduled backup starts within 5 minutes of that time, and only
  within the **2 hours after it**. On the day you install or upgrade the app (or turn the schedule
  on), the first scheduled backup therefore starts right away only if that is within those 2 hours;
  later in the day it runs the next day. A window that runs past midnight belongs to the day it
  started (with `23:00`, until 01:00 the next morning). If another backup is still running until
  the 2 hours are over, that day's scheduled backup is skipped.
- **Backups to keep** (default 30, 1–365): when a backup finishes, finished backups beyond this
  number (scheduled and manual together, oldest first) are deleted. **With a small number, a manual
  backup can delete today's scheduled one**: with 1, for example, a manual backup taken after
  today's scheduled backup deletes it, the scheduler then makes today's scheduled backup once more
  (if it is still within the 2 hours), and that one in turn deletes the manual backup. Keep this
  number well above the number of manual backups you take in a day.
- **Failed backups** are deleted 7 days after they failed. This is checked on every 5-minute run
  while no backup is queued, running or being deleted (and when a backup finishes), so it does not
  depend on a later backup finishing.
- **Include attachments in scheduled backups** (default off). Attachments can make backups large;
  on the Cloudflare Free plan a backup with attachments usually cannot finish
  ([below](#cloudflare-free-plan)).

Backups run in small steps every 5 minutes (a Worker cron, or the scheduler on Node), so a large
backup takes several runs. The page shows the table and row count reached so far. On Workers Paid,
set `WORKERS_PLAN` to `paid` ([configuration](configuration.md)): a backup then starts as soon as
it is created and usually finishes in one run.

### Back up now

**Back up now** queues a manual backup, optionally with attachments. **Only one backup job runs at
a time**: while one is queued or running, a second one is refused (`409 BACKUP_RUNNING`) and the
scheduled backup waits.

### Download

**Download** creates a 5-minute link and the browser saves
`sub2api-ticket-backup-<YYYYMMDD-HHmmss UTC>-<id>.tar.gz`. Each download is in the audit log
(`backup.download`). Check a downloaded file with
`sub2api-ticket restore <file> --check` ([below](#commands-and-options)).

### Delete, and skipping a day

**Delete** works in any state: a running backup stops at its next step, then its files and its row
are removed.

**To skip today's scheduled backup, turn off "Back up every day"** before the scheduled time and
turn it back on at least 2 hours after it (or the next day). Deleting today's scheduled backup
within 2 hours after its time does not skip the day: the next run sees no backup for today and
creates it again. (Turning the schedule back on within those 2 hours also starts today's backup
right away.)

### Where backups are stored, and what that does not protect against

| Runtime | Location |
| --- | --- |
| Cloudflare Workers | the R2 bucket of the attachments, under `backups/` |
| Docker / Node, `STORAGE_DRIVER=local` | `STORAGE_DIR/backups/` (in Docker: the `/data` volume, next to the database) |
| Docker / Node, `STORAGE_DRIVER=s3` | the S3 bucket of the attachments, under `backups/` |

A backup on the same disk as the database does **not** survive the loss of that disk, and one in
the same bucket does not survive the loss of the bucket or of the account. **Download backups
regularly** to somewhere else, or copy the `backups/` prefix to a second location (see
[versioning and replication](#versioning-and-replication-for-attachment-storage)).

<a id="cloudflare-free-plan"></a>
## Cloudflare Free plan

The Workers Free plan gives each cron invocation **10 ms of CPU** (Paid: 30 s by default). The app
does not know which plan you are on, so backups adapt to what they can do:

- A step reads up to 2,000 rows, turns them into JSON and compresses them. On Free that often
  exceeds 10 ms and Cloudflare stops the invocation. The next run notices and **halves the batch**,
  down to 50 rows. After 3 clean steps in a row the batch doubles again (up to 2,000), so one slow
  step does not slow down the rest.
- If the batch is already at 50 rows and 3 steps in a row are stopped, the backup fails with
  **`CPU_LIMIT`**. A backup not finished within **7 days** fails with **`TIMEOUT`**. The Backups
  page links here in both cases. While a backup runs, the scheduled backups of the following days
  wait for it.
- The automation that runs in the same 5-minute invocation (SLA warnings, auto-resolve, auto-close)
  runs **before** the backup step, so it is not affected. Cloudflare's metrics show the stopped
  invocations as `exceededCpu`.

**Throughput, in rows per day.** One backup step runs per 5-minute invocation, 288 a day. A step
reads at most the batch of `s` rows, and also at most 6 pages of its table: 6 × 200 = 1,200 rows of
`messages` and 6 × 100 = 600 rows of `email_outbox` (the delivery log), 3,000 of most other tables.
So a day exports at most `288 × s` rows, and fewer of those two tables when the batch is large:

| Batch | Most tables, rows per day (at most) | `messages` | `email_outbox` | Typical for |
| --- | --- | --- | --- | --- |
| 2,000 | 576,000 | 345,600 | 172,800 | Workers Paid |
| 200 | 57,600 | 57,600 | 57,600 | Free, mid-sized steps |
| 50 (minimum) | 14,400, minus stopped runs | the same | the same | Free, worst case |

Add up the days per table (messages are usually most of the rows). A site with a few
thousand tickets and a few tens of thousands of messages usually finishes in one or two days on
Free. To see your numbers (`sub2api-ticket` is the D1 database name; use yours if you chose
another):

```sh
wrangler d1 execute sub2api-ticket --remote --command "SELECT
  (SELECT count(*) FROM tickets) AS tickets, (SELECT count(*) FROM messages) AS messages,
  (SELECT count(*) FROM audit_logs) AS audit, (SELECT count(*) FROM email_outbox) AS outbox,
  (SELECT count(*) FROM notification_events) AS events"
```

Also on Free:

- **Leave attachments out of scheduled backups.** A step handles one attachment, which almost
  always takes more than 10 ms. Back attachments up with the script below or by
  [copying the bucket](#versioning-and-replication-for-attachment-storage).
- D1 Free allows 5 million rows read per day. A daily full backup reads every row once.

**D1 Free write budget.** D1 Free also allows only **100,000 rows written per day** (UTC). Past
that, D1 refuses every write until 00:00 UTC: new tickets, replies, sign-ins and backups all fail
for the rest of the day. Every row inserted, updated or deleted counts, **and so does each index
entry it changes**: deleting one row of the delivery log writes about 4 rows. Workers Paid has no
daily limit (writes beyond the monthly allowance are billed).

- **Retention** deletes at most **50 rows per table per hourly run on D1** (500 on Docker / Node):
  at most 1,200 rows per table a day. That is roughly **4,000 to 15,000 rows written a day** at
  most: about 160 per run (3,900 a day) as measured on a local D1, up to about 15,000 if each index
  entry counts as Cloudflare documents. The real figure will be checked on a deployed D1.
- **Backups** write little: at most about 1,200 rows a day (one progress update per step).
- **Automation** writes when tickets change state: when many tickets cross an SLA warning,
  auto-resolve or auto-close at once (a large backlog), one 5-minute run can write up to about 270
  rows.
- **So a backlog drains slowly on D1.** Days needed ≈ old rows in a table ÷ 1,200, for each table
  at the same time: 20,000 delivery records older than the period take about 17 days, 100,000
  about 12 weeks (the rate is the same on Workers Paid). Nothing else waits for it.
- **A restore writes every row of the backup** (plus its index entries, plus the deletes of the
  rows it replaces with `--force`) against the same budget. `restore.sh` estimates this and stops
  above 90,000 unless you add `--allow-large` ([restore.sh](#restoresh)).
- Large deletes and imports you run yourself (`wrangler d1 execute`) count against it too.

**When to switch to the local script.** If backups fail with `CPU_LIMIT` or `TIMEOUT`, or your row
count is more than about two days of the worst case (roughly 25,000 rows), back up from your own
computer with [`scripts/cloudflare/backup.sh`](#backupsh) (it uses `wrangler d1 export` and is not
subject to Worker limits), on a schedule of your choice. Turn off **Back up every day** if the
in-app backup keeps failing. In between, **D1 Time Travel** can return the database to any minute
of the last 7 days on Free (30 on Paid); see [what the platforms offer](#what-the-platforms-offer).

On Workers Paid each step uses far less than the 30-second default; you do not need to raise
`limits.cpu_ms`. **For large databases use [`backup.sh`](#backupsh) on Paid too**: from a few
hundred thousand rows the in-app backup takes days (by the table above, 500,000 messages alone take
about a day and a half), the daily schedule waits for it, and a backup not finished in 7 days fails
with `TIMEOUT`.

## Restore with the command line

**Restoring is done with the command line only**; the app has no restore button. The command is
`sub2api-ticket` (in the Docker image it is on the `PATH`; from a source checkout it is
`node packages/server/dist/cli.js` after `pnpm --filter @sub2api-ticket/server build`, run as the
service user as shown under [Node](#node); in the Cloudflare release bundle it is
`node cli/dist/cli.js`, see [below](#in-the-release-bundle)).

What a restore does:

1. **Checks the whole archive before writing anything**: format and version, gzip checksums, every
   entry name and column against a whitelist, row counts against `summary.json`, and the
   `APP_SECRET` check. Any problem: exit code 3 or 4, nothing written.
2. Migrates the target database to the current schema. It refuses a target that already has data
   (any user or ticket) unless you add `--force`. A freshly deployed, empty instance needs no
   `--force`.
3. Empties every table that backups cover (with `--force` that deletes the existing data; the list
   of backups is kept), then writes the backup. A backup from an older version is migrated forward
   on the way; a backup from a newer version is refused (upgrade the app first).
4. Puts the attachment files into the configured storage, if the archive has them.
5. Prints a one-line JSON report.

The restored data gets a new email-link generation (the same rule as **Revoke all email links**):
every email link, link session and image URL handed out before the restore stops working, also
those issued after the backup was made. New mail carries new links.

Rows whose parent was missing (a backup taken while users kept working) are dropped or have the
reference cleared; the report counts them per table.

A restore marks any in-app backup that is queued or running as **failed**: it would otherwise go
on with the restored data and finish as an archive that mixes data from before and after the
restore. The Backups page shows it as **"A backup step failed: superseded by restore"**. Start a
new backup after the restore if you want one.

### Before you restore

- [ ] The target runs **the same app version** as, or a newer one than, the backup.
- [ ] `APP_SECRET` is **the one the backup was made with** (or you accept `--drop-secrets`).
- [ ] The **app is stopped**, so nobody writes while you restore.
- [ ] For a non-empty target: you have a copy of its current data, then use `--force`.
- [ ] The archive passes `sub2api-ticket restore <file> --check`.

### Docker

The container runs as user `node` (uid 1000), so the archive must be readable by it.

```sh
docker compose stop app
docker compose run --rm -v "$PWD/backups:/restore:ro" app \
  sub2api-ticket restore /restore/sub2api-ticket-backup-20261208-030012-0193a4c2.tar.gz \
  && docker compose start app
```

The app starts again only if the restore exits 0. Otherwise read the error and the
[exit code](#exit-codes), fix the cause and run the restore again before starting the app.

`docker compose run` uses the same environment as the app (`.env`: `APP_SECRET`, the database and
storage settings). With the PostgreSQL setup add `-f docker-compose.postgres.yml` to every command.
Any path the container can read works, including a file under `/data`. For very large archives
give the temporary database a roomier place, for example `--tmp-dir /data/restore-tmp`. The
directory is created if it does not exist; the restore works in a temporary subdirectory of it and
removes only that subdirectory afterwards, so `/data/restore-tmp` itself stays (remove it if you
like).

### Node

```sh
sudo systemctl stop sub2api-ticket
# The CLI runs as the service user, so the archive must be readable by it.
sudo install -o sub2api-ticket -g sub2api-ticket -m 600 \
  sub2api-ticket-backup-….tar.gz /var/lib/sub2api-ticket/restore.tar.gz
# The rest runs only if the restore exits 0.
sudo systemd-run --uid=sub2api-ticket --gid=sub2api-ticket \
  -p EnvironmentFile=/etc/sub2api-ticket/env \
  -p WorkingDirectory=/opt/sub2api-ticket/packages/server \
  --wait --pty /usr/bin/node dist/cli.js restore /var/lib/sub2api-ticket/restore.tar.gz \
  && sudo rm /var/lib/sub2api-ticket/restore.tar.gz \
  && sudo systemctl start sub2api-ticket
```

**Check the exit code before you start the service.** With the `&&` chain above a failed restore
stops there: the archive copy stays and the service stays stopped. Read the error and the
[exit code](#exit-codes), fix the cause and run the restore again.

The CLI must run as the service user with the service's environment: the environment file is
readable only by root, and the database and attachment directory under `/var/lib/sub2api-ticket`
belong to `sub2api-ticket`. `systemd-run` does both and returns the CLI's exit code. User, paths and
working directory match the unit in [Node](deploy/node.md#systemd); adjust them if yours differ.
Use `--pipe` instead of `--pty` to capture the JSON report, for example `… --pipe … > report.json`.

### Commands and options

```text
sub2api-ticket backup  --out <file> [--with-attachments] [--from-d1-export <dump.sql>]
sub2api-ticket restore <file> [--force] [--drop-secrets] [--skip-attachments] [--check]
                              [--to-d1-sql <out.sql>] [--tmp-dir <dir>]
sub2api-ticket --version | --help
```

| Option | Meaning |
| --- | --- |
| `backup --out <file>` | Write a backup of the configured database (Node / Docker) to `<file>`. It can run while the app runs; stop the app first when the backup is for a move. |
| `--with-attachments` | Include the attachment files (needs the `STORAGE_*` settings). |
| `--from-d1-export <dump.sql>` | Make the backup from a `wrangler d1 export` SQL file instead of a database (used by `backup.sh`). |
| `restore <file>` | Restore into the configured database and storage. |
| `--force` | Restore into a database that already has data, replacing it. |
| `--drop-secrets` | Restore without the sealed secrets ([below](#app_secret-and---drop-secrets)). |
| `--skip-attachments` | Restore the rows but not the attachment files. Needed when the archive contains attachment files and `STORAGE_DRIVER` is not set; without it the restore then stops with exit code 1. |
| `--check` | Only validate the archive (including the `APP_SECRET` check); touches no database. |
| `--to-d1-sql <out.sql>` | Write a SQL file for D1 instead of writing a database (used by `restore.sh`). The SQL assumes a D1 already migrated to this version's latest schema; `restore.sh` migrates it first. With `STORAGE_DRIVER` set it also uploads the attachments. |
| `--tmp-dir <dir>` | Where the temporary staging database goes (default: the system temp directory). The directory is created if needed; the restore works in a temporary subdirectory of it and removes only that. |

### Environment per command

The command line reads the same variables as the server ([configuration](configuration.md)), but
only those the command needs; `SUB2API_BASE_URL` and `PUBLIC_URL` are never required.

| Command | Required | Optional |
| --- | --- | --- |
| `backup --out` | `APP_SECRET`; `DB_DRIVER` and `SQLITE_PATH` or `DATABASE_URL` | `STORAGE_*` (required with `--with-attachments`) |
| `backup --from-d1-export` | `APP_SECRET` | `STORAGE_*` (required with `--with-attachments`; R2 through its S3 API) |
| `restore` (into a database) | `APP_SECRET`; `DB_DRIVER` and `SQLITE_PATH` or `DATABASE_URL` | `STORAGE_*` (required for an archive with attachment files, unless `--skip-attachments`) |
| `restore --to-d1-sql` | `APP_SECRET` | `STORAGE_*` (required for an archive with attachment files, unless `--skip-attachments`) |
| `restore --check` | `APP_SECRET` | – |

- `APP_SECRET` is always required: a backup records a check value derived from it, and a restore
  (even with `--drop-secrets`, after which the app runs with this `APP_SECRET`) compares it.
- Without `STORAGE_DRIVER`, a restore of an archive that contains attachment files stops with
  exit code 1 and writes nothing, unless you add `--skip-attachments` (the files are then left out
  and the report counts them as missing). `backup --with-attachments` without it stops with exit
  code 1 too. The server defaults `STORAGE_DRIVER` to `local`, the command line does not: set it
  explicitly in the environment the command line uses.
- `STORAGE_*` means `STORAGE_DRIVER` and, for it, `STORAGE_DIR` or the `S3_*` variables.

### Exit codes

| Code | Name | Meaning |
| --- | --- | --- |
| 0 | `OK` | Success. |
| 1 | `USAGE` | Wrong arguments, a missing or invalid variable, or an unexpected error. |
| 2 | `TARGET_NOT_EMPTY` | The target already has users or tickets; add `--force` to replace them. |
| 3 | `BACKUP_INCOMPATIBLE` / `BACKUP_CORRUPT` | The backup is from a newer version, not a backup of this app, truncated, damaged or repacked. Normally nothing was written. **Exception:** the file changed while the attachments were being restored (every pass checks the archive again); then the database may already be restored. |
| 4 | `SECRET_MISMATCH` | `APP_SECRET` differs from the backup's, or the backup has no check value; use the original `APP_SECRET` or add `--drop-secrets`. Nothing was written. |
| 5 | `STORAGE_FAILED` | The attachment storage failed. Two cases, the error message says which: **the storage check failed** before any data was written (fix the storage settings and run it again); or **the database was restored and writing the attachment files failed** afterwards: fix the storage and run the same restore again **with `--force`**, since the target is no longer empty. |

### Output

Progress goes to stderr. stdout is a single JSON line:

```json
{"ok":true,"backupId":"0193a4c2-…","schemaVersion":6,"targetMigration":"0006_backup.sql",
 "tables":{"tickets":{"rows":1520,"dropped":0,"nulled":0},"…":{}},
 "indexes":{"tickets":7,"…":0},"attachments":{"restored":310,"missing":0},"secrets":"kept"}
```

`schemaVersion` is the backup's schema; `targetMigration` is the newest migration of this command
line, the schema the restored data is in (`restore.sh` compares it with D1's). `dropped` and
`nulled` count rows whose parent was missing; `indexes` is the number of indexes per table the
restore fills, primary key included (`restore.sh` estimates D1 rows written from it); `secrets` is
`kept` or `dropped`.

## Cloudflare: backup and restore scripts

Both scripts run on your own computer, use `wrangler` (logged in with `wrangler login`, or with
`CLOUDFLARE_API_TOKEN` set) and the command line above. Run them from one of:

- **the root of a source checkout** of **the same version** as the deployed Worker, after
  `pnpm install` and `pnpm --filter @sub2api-ticket/server build`;
- **the unpacked release bundle** of that version ([below](#in-the-release-bundle)).

The default paths in the table are relative to the **current directory**, so run the scripts from
that directory (for example `scripts/cloudflare/backup.sh …`), not from `scripts/cloudflare/`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `APP_SECRET` | – (required) | The Worker's `APP_SECRET`. |
| `D1_DATABASE` | `DB` | The D1 database (binding name or database name). |
| `WRANGLER_CONFIG` | the bundle's `wrangler.jsonc`, else `packages/server/wrangler.jsonc` | The wrangler config of your deployment. Set it to `wrangler.jsonc` for the Deploy button (repository root); in the release bundle the default is already right. |
| `D1_TARGET` | `--remote` | `--remote`, or `--local` for a local D1 (tests, drills; see the [restore drill](#restore-drill)). |
| `SUB2API_TICKET_CLI` | the bundle's `cli/dist/cli.js`, else `node packages/server/dist/cli.js` | How to run the command line. It is split on spaces, so it cannot be a path that contains spaces. |
| `STORAGE_DRIVER=s3` and `S3_*` | – | Only for attachments: R2 through its S3 API. `S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`, `S3_BUCKET=sub2api-ticket-attachments`, `S3_REGION=auto`, and the keys of an R2 API token with Object Read & Write on that bucket. Without them, `restore.sh` refuses a backup that contains attachment files unless you add `--skip-attachments`. |

### backup.sh

```sh
APP_SECRET=… scripts/cloudflare/backup.sh ./sub2api-ticket-backup.tar.gz [--with-attachments]
```

It runs `wrangler d1 export` and turns the SQL into a regular backup
(`sub2api-ticket backup --from-d1-export`). **While `d1 export` runs, D1 blocks other requests to
the database**, so run it off-peak. It is not subject to Worker limits, which makes it the way to
back up on the Free plan.

If the export comes back empty (for example when you answer "no" to wrangler's confirmation
prompt), it exits 1 and writes no backup.

### restore.sh

```sh
APP_SECRET=… scripts/cloudflare/restore.sh ./sub2api-ticket-backup-….tar.gz \
  [--force] [--drop-secrets] [--skip-attachments] [--allow-large]
```

- `--force`: replace a database that already has users or tickets.
- `--drop-secrets`: restore with another `APP_SECRET` ([below](#app_secret-and---drop-secrets)).
- `--skip-attachments`: restore without the attachment files. Needed when the backup contains
  attachment files and `STORAGE_DRIVER` is not set; otherwise step 0 stops with exit 1
  (`error: the backup holds N attachments, but STORAGE_DRIVER is not set.`) before D1 is touched.
- `--allow-large`: go ahead although the import is estimated at more than 90,000 rows written
  (below).

**Large restores and the D1 Free write budget.** In step 2b the script estimates the rows the
import writes: for every table the import empties and fills, (rows in the backup + rows already in
D1, which are deleted) × (1 + the table's indexes, primary key included), with the index counts
from the `indexes` field of the `--check` report. It prints
`about N rows written (D1 bills each written row once per index as well)`. Above **90,000** with
`--remote` (the default) it stops with exit 1 and `error: this import would write about N rows. …
Nothing was changed.`, unless you add `--allow-large`: on Workers Free (100,000 rows written per
day, see [above](#cloudflare-free-plan)) the import would stop part-way and leave the database half
imported. With `--allow-large`, or with `D1_TARGET=--local`, it only warns. On Paid, add
`--allow-large`. On Free, switch to Paid for the restore, or restore a smaller database, or restore
into [Docker](#docker) / [Node](#node) instead.

**The checkout or bundle must be the version of the deployed Worker.** Step 3 migrates D1 forward
to the command line's schema, so a newer checkout would migrate the live database ahead of the
Worker, and an older one is refused.

It works in this order; nothing in D1 changes before step 3:

0. `restore --check`: the whole backup and the `APP_SECRET` check (exit 3: damaged or too new;
   exit 4: another `APP_SECRET`). A backup with attachment files and no `STORAGE_DRIVER`: exit 1
   unless `--skip-attachments`.
1. **Read-only:** the D1 schema must not be ahead of the command line (a newer migration, or the
   same number under another name): otherwise exit 1, use the command line of the deployed
   version. A D1 without migrations is new.
2. **Read-only:** the database must be empty (no users or tickets; missing tables count as empty).
   A non-empty one without `--force`: exit 2.

   2b. **Read-only:** estimates the rows written by the import (above); more than 90,000 with
   `--remote` and without `--allow-large`: exit 1.
3. `wrangler d1 migrations apply`, then the newest migration must be exactly the command line's:
   otherwise exit 1 (deploy the same version first).
4. With `--remote` only: **records a D1 Time Travel bookmark** (`wrangler d1 time-travel info`),
   prints it and saves it in the **current directory** as
   `restore-bookmark-<UTC yyyymmdd-HHMMSS>.txt`: the bookmark on the first line, then two comment
   lines (`#`) naming the backup and the rollback command. `--local` has no Time Travel: skipped
   with a notice.
5. Converts the backup to SQL (`restore --to-d1-sql`; with `STORAGE_DRIVER` set this also uploads
   the attachments to R2) and runs it with `wrangler d1 execute --file`. The SQL also marks queued
   or running in-app backups as failed ("superseded by restore", see
   [above](#restore-with-the-command-line)).
6. **Checks that the import landed:** at least as many users and tickets as the backup has (more
   is fine: a live Worker can get a sign-in right after the import), and the `links` row in D1
   carries the nonce of this import's SQL. wrangler exits 0 when its "Ok to proceed?" prompt is
   declined, so this is how a declined import is detected.

Exit codes: 0 restored; 2 not empty (step 2); 3, 4 or 5 from the command line in step 0 or 5, with
D1 unchanged; 1 for everything else, including a failed or undetected import (step 5 or 6).

**There is no automatic rollback.** If the import fails part-way, or step 6 finds it did not land,
the database can be left half imported. The script then exits 1 and prints the command that
returns the database to the bookmark of step 4, with your database and config filled in:

```sh
wrangler d1 time-travel restore DB --bookmark=<bookmark> --config packages/server/wrangler.jsonc
```

Check the situation, then run it yourself; **the script never runs it for you**. A Time Travel
rollback only returns D1: **attachment files that step 5 uploaded to R2 stay** (it is harmless:
they are the backup's own files under their own keys). If you import a SQL file by hand instead,
record the bookmark yourself first with `wrangler d1 time-travel info sub2api-ticket`.

### In the release bundle

The Workers bundle attached to each GitHub release (see [Cloudflare](deploy/cloudflare.md#release-bundle))
contains `scripts/cloudflare/backup.sh`, `restore.sh` and the command line they run, in `cli/`
(`cli/dist/cli.js` with its migrations), of the same version as the bundle's Worker. No checkout
is needed. In the unpacked bundle directory:

```sh
npm install --omit=dev --prefix cli     # once: the command line's packages (Node.js 22 or later)
npm install -g wrangler                 # if you do not have it yet
APP_SECRET=… scripts/cloudflare/backup.sh ./backup.tar.gz
```

In the bundle the scripts use its `wrangler.jsonc` and `cli/dist/cli.js` by default, so
`WRANGLER_CONFIG` and `SUB2API_TICKET_CLI` need not be set (they still override the defaults). The
scripts stop with the `npm install` command if the command line's packages are missing.
`selftest-local.sh` needs a checkout and is not in the bundle.

## Moving between platforms

The archive is the same everywhere, so Cloudflare ↔ Docker and SQLite ↔ PostgreSQL moves are a
backup on one side and a restore on the other:

1. **Same version on both sides.** Upgrade the old side first if needed.
2. **Same `APP_SECRET`** on the new side. Otherwise the secrets are dropped and must be entered
   again (and everyone signs in again).
3. **Deploy the new side** with its database and storage, but do not announce it yet.
4. **Stop writes on the old side** (stop the app, or for Workers, pick a quiet time) and make the
   backup:
   - in the app (**Back up now**, with attachments if you want the files moved) and **Download**;
   - or `sub2api-ticket backup --out … [--with-attachments]` on Node / Docker;
   - or `scripts/cloudflare/backup.sh … [--with-attachments]` on Cloudflare.
5. **Restore on the new side**: [Docker](#docker), [Node](#node) or
   [`restore.sh`](#restoresh) (give it the R2 `S3_*` variables to restore attachments into R2).
6. **Attachments not in the archive?** Copy the objects under `att/` from the old storage to the
   new one with the same keys, for example `rclone copy old:bucket/att new:bucket/att` (for the
   local driver the old files are under `STORAGE_DIR/att/`).
7. **Switch over**: point the sub2api menu at the new `PUBLIC_URL` ([sub2api menu](sub2api-menu.md)).
   Links in mail sent before the move keep the old address.
8. **Check**: open the app from sub2api as an admin, open a ticket with images, send a test email,
   and look at `/healthz`.

SQLite ↔ PostgreSQL on Docker / Node is the same: the new side has `DB_DRIVER=postgres` and
`DATABASE_URL` (or the other way round).

## `APP_SECRET` and `--drop-secrets`

A backup records a check value derived from `APP_SECRET`, not the secret itself. A restore compares
it with the current `APP_SECRET`:

- **same secret**: everything is restored, including the sealed secrets;
- **different secret, or a backup without a check value** (`secretCheck: null`, possible only for
  archives not made by this app): refused with exit code 4. Use the original `APP_SECRET`, or add
  `--drop-secrets`.

With `--drop-secrets` everything is restored except the sealed secrets: the SMTP password, Resend
API key, Turnstile secret key and sub2api admin API key are cleared, and email, Turnstile and the
user context panel are turned off. The report says `"secrets":"dropped"`. Afterwards an admin
enters those secrets again and turns the features back on. Sessions and email links signed with the
old secret no longer work: users reload sub2api, and new mail carries new links.

## What the platforms offer

These complement the app's backups; none of them copies attachments held in R2 or S3.

- **D1 Time Travel** (Cloudflare): the database at any minute of the last **7 days on Free, 30 on
  Paid**, with no setup.

  ```sh
  wrangler d1 time-travel info sub2api-ticket                       # current bookmark
  wrangler d1 time-travel restore sub2api-ticket --timestamp=2026-12-08T03:00:00Z
  ```

  It replaces the whole database. Useful for "undo the last hour"; not a copy outside Cloudflare.
- **PostgreSQL**: `pg_dump` on your own schedule, for example with the compose setup:

  ```sh
  docker compose -f docker-compose.postgres.yml exec -T db pg_dump -U tickets -Fc tickets > tickets.dump
  ```

  Restore with `pg_restore --clean --if-exists`. Reusing sub2api's server, dump only this app's
  database.
- **SQLite**: a consistent snapshot while the app runs, with `VACUUM INTO`:

  ```sh
  docker compose exec app node -e "require('better-sqlite3')('/data/tickets.db').exec(\"VACUUM INTO '/data/tickets-snapshot.db'\")"
  ```

  Or stop the app and copy the whole `/data` volume (see the end of `docker-compose.yml`); that
  also copies local attachments.

## Versioning and replication for attachment storage

Attachments and backups live in the storage bucket, so protect the bucket too. Note that versioning
keeps deleted objects, including old backups (personal data): add a rule that expires old versions.

- **AWS S3**: turn on versioning, then expire old versions:

  ```sh
  aws s3api put-bucket-versioning --bucket sub2api-ticket-attachments \
    --versioning-configuration Status=Enabled
  aws s3api put-bucket-lifecycle-configuration --bucket sub2api-ticket-attachments \
    --lifecycle-configuration '{"Rules":[{"ID":"expire-old-versions","Status":"Enabled",
      "Filter":{},"NoncurrentVersionExpiration":{"NoncurrentDays":30}}]}'
  ```

  For a copy in another region, add a replication rule (S3 console → bucket → **Management →
  Replication rules**; versioning must be on for both buckets).
- **Alibaba Cloud OSS**: in the OSS console turn on **Versioning** for the bucket, add a lifecycle
  rule for previous versions, and optionally **Cross-Region Replication** to a second bucket.
- **MinIO**: `mc version enable myminio/sub2api-ticket-attachments`, and `mc replicate add` for a
  second site.
- **Cloudflare R2** has no object versioning. Copy the bucket on a schedule to a second bucket
  (preferably another account or provider) with rclone, using `copy` so deletions are not
  propagated:

  ```sh
  rclone copy r2:sub2api-ticket-attachments offsite:sub2api-ticket-attachments-copy
  ```

  R2 **bucket locks** can protect that copy. Do not put a lock on the app's own bucket: the app
  deletes objects (orphaned uploads, retention, old backups) and a lock makes those deletes fail.

## Restore drill

Rehearse a restore before you need one, and again after upgrades:

- [ ] Take the latest finished backup (**Download**, or `backup.sh` on Cloudflare).
- [ ] `sub2api-ticket restore <file> --check` exits 0.
- [ ] Restore into a scratch instance (for example Docker with SQLite on a new volume, same
  `APP_SECRET`); it exits 0 without `--force`.
- [ ] The report's row counts match the backup's counts on the Backups page; `dropped` and
  `nulled` are 0 or explained.
- [ ] The scratch instance starts, `/healthz` is `ok`, and email settings still show "set".
- [ ] With a different `APP_SECRET`: exit 4; with `--drop-secrets`: success and
  `"secrets":"dropped"`.
- [ ] On Cloudflare, rehearse `restore.sh` against a local D1 (no account involved), in one of two
  ways:
  - `scripts/cloudflare/selftest-local.sh` from a checkout (below);
  - or your backup with `D1_TARGET=--local` and **a copy of the wrangler config in a directory of
    its own**, with the migrations linked next to it. The local D1 lives next to the config
    (`.wrangler/state`), so a plain `--local` with the default config writes into the same local
    D1 that `wrangler dev` uses.

    ```sh
    mkdir drill
    # in a checkout:
    cp packages/server/wrangler.jsonc drill/ && ln -s "$PWD/packages/server/migrations" drill/migrations
    # or in the release bundle:
    cp wrangler.jsonc drill/ && ln -s "$PWD/migrations" drill/migrations

    WRANGLER_CONFIG=drill/wrangler.jsonc D1_TARGET=--local APP_SECRET=… \
      scripts/cloudflare/restore.sh <file>
    rm -rf drill    # the local D1 holds the restored personal data
    ```
- [ ] Note how long it took and how big the archive was; delete the scratch data (it holds personal
  data).

### selftest-local.sh

`scripts/cloudflare/selftest-local.sh` tests `backup.sh` and `restore.sh` end to end against a
throwaway local D1 (`D1_TARGET=--local`, a temporary wrangler state directory). It never contacts a
Cloudflare account and leaves nothing behind. Run it from a checkout after `pnpm install` (it
builds the command line itself; about two to three minutes):

```sh
bash scripts/cloudflare/selftest-local.sh
```

It builds a seed data set, backs it up, and checks: a restore with another `APP_SECRET` exits 4
before D1 is touched; a restore into an empty D1 works; again without `--force` exits 2, with
`--force` replaces; a declined import and a declined export are caught (exit 1); the D1 backup
restores into SQLite with the same data as the seed; and the schema refusals (D1 ahead of the
command line, or behind it with data) leave D1 unchanged. CI runs it as well.
