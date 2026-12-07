#!/usr/bin/env bash
# Restores a sub2api-ticket backup into the D1 database of a Cloudflare Workers deployment.
#
# Usage: scripts/cloudflare/restore.sh <backup.tar.gz> [--force] [--drop-secrets]
#                                      [--skip-attachments] [--allow-large]
#
#   --force             replace a database that already has users or tickets (otherwise exit 2)
#   --drop-secrets      restore with a different APP_SECRET: the stored secrets are dropped
#   --skip-attachments  restore without the backup's attachment files (otherwise a backup with
#                       attachments needs STORAGE_DRIVER=s3: exit 1 before D1 is touched)
#   --allow-large       go on although the import is estimated at more than 90,000 rows written
#                       (D1 Free allows 100,000 a day: the import would stop half way there)
#
# Environment:
#   APP_SECRET          the Worker's APP_SECRET (required)
#   D1_DATABASE         the D1 database, binding or database name (default: DB)
#   WRANGLER_CONFIG     the deployment's wrangler config (default: the release bundle's
#                       wrangler.jsonc when run from the bundle, otherwise
#                       packages/server/wrangler.jsonc)
#   D1_TARGET           --remote (default) or --local
#   SUB2API_TICKET_CLI  how to run the command line, split on spaces (so no path with spaces).
#                       Default: in the release bundle its cli/dist/cli.js (after
#                       `npm install --omit=dev --prefix cli`), otherwise
#                       node packages/server/dist/cli.js (a checkout, after the server build)
#   STORAGE_DRIVER=s3 and S3_*  restore the attachments into R2 through its S3 API; a backup
#                       with attachments and no STORAGE_DRIVER is refused unless --skip-attachments
# Relative paths are relative to the current directory (defaults: the repository root).
#
# Order of work (steps 0–2 only read D1; step 3 applies migrations; the data changes from step 5):
#   0. the command line checks the whole backup and APP_SECRET (`restore --check`); exit 3: damaged
#      or too new, exit 4: other APP_SECRET;
#   1. schema: a D1 whose newest migration is newer than the command line's is refused (exit 1:
#      use the command line of the deployed version); a D1 without migrations is new;
#   2. a database with users or tickets is refused without --force (exit 2); missing tables: empty;
#      then the rows the import writes are estimated: (backup rows + rows already in D1, which are
#      deleted) × (1 + the table's indexes), as D1 bills them. Above 90,000 with --remote: exit 1
#      unless --allow-large (D1 Free: 100,000 rows written per day; Workers Paid, or several days);
#   3. `wrangler d1 migrations apply` (read-only above this line), then the newest migration must
#      be the command line's: otherwise exit 1 (deploy the same version first);
#   4. --remote: the current D1 Time Travel bookmark is printed and saved to
#      restore-bookmark-<time>.txt (--local has no Time Travel: skipped with a notice);
#   5. `restore --to-d1-sql` (which also restores attachments when STORAGE_DRIVER is set), then
#      `wrangler d1 execute --file`;
#   6. the import must have landed (wrangler exits 0 when its "Ok to proceed?" prompt is declined):
#      the `links` row carries the nonce of this import's SQL, and there are at least as many users
#      and tickets as step 0 counted (a live Worker may add some right after the import).
# There is no automatic rollback: a failed import can leave the database half imported. The script
# then exits non-zero and prints the `wrangler d1 time-travel restore` command that returns the
# database to the bookmark of step 4. It never runs that command itself.
set -euo pipefail

usage() {
  echo "usage: $0 <backup.tar.gz> [--force] [--drop-secrets] [--skip-attachments] [--allow-large]" >&2
  exit 1
}

archive=''
force=0
large=0
skipping=0
drop=()
skip=()
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    --drop-secrets) drop=(--drop-secrets) ;;
    --skip-attachments) skip=(--skip-attachments) skipping=1 ;;
    --allow-large) large=1 ;;
    -*) echo "error: unknown option $arg" >&2; usage ;;
    *)
      if [ -n "$archive" ]; then usage; fi
      archive=$arg
      ;;
  esac
done
if [ -z "$archive" ]; then usage; fi
if [ ! -f "$archive" ]; then
  echo "error: $archive is not a file" >&2
  exit 1
fi
if [ -z "${APP_SECRET:-}" ]; then
  echo "error: set APP_SECRET to the Worker's APP_SECRET" >&2
  exit 1
fi

db=${D1_DATABASE:-DB}
target=${D1_TARGET:---remote}
case "$target" in
  --remote | --local) ;;
  *) echo "error: D1_TARGET must be --remote or --local, not '$target'" >&2; exit 1 ;;
esac

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# The release bundle has its command line in cli/ and its wrangler.jsonc two levels above this
# script (a checkout has neither cli/dist/cli.js there).
bundle=$(cd "$here/../.." && pwd)
bundled=$bundle/cli
if [ -f "$bundled/dist/cli.js" ] && [ -f "$bundle/wrangler.jsonc" ]; then
  config=${WRANGLER_CONFIG:-$bundle/wrangler.jsonc}
else
  config=${WRANGLER_CONFIG:-packages/server/wrangler.jsonc}
fi
if [ -n "${SUB2API_TICKET_CLI:-}" ]; then
  read -r -a cli <<<"$SUB2API_TICKET_CLI"
elif [ -f "$bundled/dist/cli.js" ]; then
  if [ ! -d "$bundled/node_modules" ]; then
    echo "error: install the bundled command line's packages first: npm install --omit=dev --prefix $(printf %q "$bundled")" >&2
    exit 1
  fi
  cli=(node "$bundled/dist/cli.js")
else
  cli=(node packages/server/dist/cli.js)
fi

# The checkout's pinned wrangler when there is one, otherwise wrangler on PATH.
if [ -x "$here/../../packages/server/node_modules/.bin/wrangler" ]; then
  wrangler=("$here/../../packages/server/node_modules/.bin/wrangler")
elif command -v wrangler >/dev/null 2>&1; then
  wrangler=(wrangler)
else
  echo "error: wrangler not found (npm install -g wrangler)" >&2
  exit 1
fi

# json_field <path> < json: the value at a dot path such as 0.results.0.name (exit 1 if missing).
json_field() {
  node -e '
    let s = ""
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let v = JSON.parse(s)
      for (const k of process.argv[1].split(".")) v = v == null ? undefined : v[k]
      if (v === undefined || v === null) process.exit(1)
      process.stdout.write(String(v))
    })' "$1"
}

# d1_value <sql> <column>: one value of the first row of a query (exit 1 if there is none).
d1_value() {
  local out
  out=$("${wrangler[@]}" d1 execute "$db" "$target" --config "$config" --json --command "$1")
  json_field "0.results.0.$2" <<<"$out"
}

# d1_json <sql>: the JSON output of one query.
d1_json() {
  "${wrangler[@]}" d1 execute "$db" "$target" --config "$config" --json --command "$1"
}

# json_field_keys <path> < json: the keys of the object at a dot path, one per line.
json_field_keys() {
  node -e '
    let s = ""
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let v = JSON.parse(s)
      for (const k of process.argv[1].split(".")) v = v == null ? undefined : v[k]
      if (typeof v !== "object" || v === null) process.exit(1)
      for (const k of Object.keys(v)) if (/^[a-z_]+$/.test(k)) console.log(k)
    })' "$1"
}

# json_names < d1 json: the `name` column of every result row, one per line.
json_names() {
  node -e '
    let s = ""
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      for (const r of JSON.parse(s)[0].results) if (/^[a-z_]+$/.test(r.name)) console.log(r.name)
    })'
}

# json_first_row < d1 json: the first result row as JSON.
json_first_row() {
  node -e '
    let s = ""
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      process.stdout.write(JSON.stringify(JSON.parse(s)[0].results[0] ?? {}))
    })'
}

# Above this many estimated rows written, a --remote import needs --allow-large (D1 Free: 100,000
# rows written per day, less what the live site writes meanwhile).
ROWS_WRITTEN_MAX=90000

# rows_written_estimate <report json> <existing counts json>: sum over the tables the import empties
# and fills of (backup rows + existing rows) × (1 + indexes).
rows_written_estimate() {
  node -e '
    const report = JSON.parse(process.argv[1])
    const existing = JSON.parse(process.argv[2])
    let n = 0
    for (const [t, idx] of Object.entries(report.indexes)) {
      const rows = (report.tables[t]?.rows ?? 0) + Number(existing[t] ?? 0)
      n += rows * (1 + idx)
    }
    process.stdout.write(String(n))' "$1" "$2"
}

# has_tables <name>...: whether all these tables exist (a new D1 has none of them). A failed
# query exits the script: it must never pass for a new database.
has_tables() {
  local list n
  list=$(printf "'%s'," "$@")
  if ! n=$(d1_value "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${list%,})" n); then
    echo "error: could not read the D1 database $db ($target)" >&2
    exit 1
  fi
  [ "$n" = "$#" ]
}

# users + tickets, as stored now (0 when the tables do not exist yet).
row_count() {
  if has_tables users tickets; then
    d1_value "SELECT (SELECT count(*) FROM users) + (SELECT count(*) FROM tickets) AS n" n
  else
    echo 0
  fi
}

# newest_migration: the newest applied migration ('' for a new database).
newest_migration() {
  if has_tables d1_migrations; then
    d1_value "SELECT COALESCE(MAX(name), '') AS name FROM d1_migrations" name
  fi
}

# links_nonce: the nonce of the stored `links` row ('' without the table, the row or a nonce).
# A failed read returns 1 (never ''): `set -e` does not reach into command substitutions.
links_nonce() {
  local v
  if has_tables settings; then
    v=$(d1_value "SELECT COALESCE((SELECT value_json FROM settings WHERE key = 'links'), '{}') AS v" v) ||
      return 1
    json_field nonce <<<"$v" || true
  fi
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "== 0. checking the backup and APP_SECRET" >&2
report=$("${cli[@]}" restore "$archive" --check ${drop[@]+"${drop[@]}"})
expected=$(json_field targetMigration <<<"$report")
want_rows=$(($(json_field tables.users.rows <<<"$report") + $(json_field tables.tickets.rows <<<"$report")))
attachments=$(json_field attachments.missing <<<"$report")
if [ "$attachments" != 0 ] && [ -z "${STORAGE_DRIVER:-}" ] && [ "$skipping" != 1 ]; then
  echo "error: the backup holds $attachments attachments, but STORAGE_DRIVER is not set." >&2
  echo "Set STORAGE_DRIVER=s3 and S3_* (R2 through its S3 API) to restore them, or add --skip-attachments to restore without them. Nothing was changed." >&2
  exit 1
fi

echo "== 1. checking the D1 schema ($db $target)" >&2
latest=$(newest_migration)
# Migration names start with their 4-digit number. Behind is fine (step 3 migrates); ahead, or the
# same number under another name, is a schema this command line does not know.
if [ -n "$latest" ] && { [ "$((10#${latest:0:4}))" -gt "$((10#${expected:0:4}))" ] ||
  { [ "${latest:0:4}" = "${expected:0:4}" ] && [ "$latest" != "$expected" ]; }; }; then
  echo "error: the D1 database is at migration '$latest', this command line at '$expected'." >&2
  echo "Use the command line of the deployed version. Nothing was changed." >&2
  exit 1
fi

echo "== 2. checking that the database is empty" >&2
rows=$(row_count)
if [ "$rows" != 0 ] && [ "$force" != 1 ]; then
  echo "error: the D1 database already has $rows users and tickets; add --force to replace everything in it. Nothing was changed." >&2
  exit 2
fi

echo "== 2b. estimating the rows written by the import" >&2
# Rows already in the tables the import empties: each delete is a row written too. (Table names
# come from the report and are checked against [a-z_]+ before they go into SQL.)
list=$(json_field_keys indexes <<<"$report" | sed "s/.*/'&'/" | paste -sd, -)
out=$(d1_json "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ($list)") ||
  { echo "error: could not read the D1 database $db ($target)" >&2; exit 1; }
counts=$(json_names <<<"$out" | sed 's/.*/(SELECT count(*) FROM "&") AS "&"/' | paste -sd, -)
existing='{}'
if [ -n "$counts" ]; then
  out=$(d1_json "SELECT $counts") ||
    { echo "error: could not read the D1 database $db ($target)" >&2; exit 1; }
  existing=$(json_first_row <<<"$out")
fi
estimate=$(rows_written_estimate "$report" "$existing")
echo "about $estimate rows written (D1 bills each written row once per index as well)" >&2
if [ "$estimate" -gt "$ROWS_WRITTEN_MAX" ]; then
  if [ "$target" = --remote ] && [ "$large" != 1 ]; then
    echo "error: this import would write about $estimate rows. The Cloudflare Workers Free plan allows 100,000 rows written per day, and D1 refuses every write (the import and the live site alike) once they are used up, which would leave the database half imported." >&2
    echo "On Workers Paid, or if you accept that risk, add --allow-large. Nothing was changed." >&2
    exit 1
  fi
  echo "warning: more than $ROWS_WRITTEN_MAX rows written; on the Workers Free plan (100,000 a day) the import can stop half way." >&2
fi

echo "== 3. applying the D1 migrations" >&2
"${wrangler[@]}" d1 migrations apply "$db" "$target" --config "$config"
latest=$(newest_migration)
if [ "$latest" != "$expected" ]; then
  echo "error: after its migrations the D1 database is at '${latest:-none}', this command line at '$expected'." >&2
  echo "Deploy the same version as this command line first (or use the command line of the deployed version)." >&2
  exit 1
fi

bookmark=''
rollback=''
if [ "$target" = --remote ]; then
  echo "== 4. recording a D1 Time Travel bookmark" >&2
  info=$("${wrangler[@]}" d1 time-travel info "$db" --config "$config" --json)
  bookmark=$(json_field bookmark <<<"$info")
  rollback=$(printf 'wrangler d1 time-travel restore %q --bookmark=%q --config %q' "$db" "$bookmark" "$config")
  file="restore-bookmark-$(date -u +%Y%m%d-%H%M%S).txt"
  printf '%s\n# before restoring %s; to return to it:\n# %s\n' "$bookmark" "$archive" "$rollback" >"$file"
  echo "bookmark before the import: $bookmark (saved to $file)" >&2
else
  echo "== 4. D1_TARGET=--local has no Time Travel: no bookmark is recorded" >&2
fi

# import_failed <reason>: the database may be half imported (or untouched); never rolls back itself.
import_failed() {
  echo "error: $1; the D1 database may be left half imported." >&2
  if [ -n "$rollback" ]; then
    echo "Check the situation; to return the database to the moment before the import, run:" >&2
    echo "  $rollback" >&2
    echo "(this script never runs it for you)" >&2
  else
    echo "Fix the cause and run this script again with --force." >&2
  fi
  exit 1
}

echo "== 5. importing" >&2
sql="$work/restore.sql"
"${cli[@]}" restore "$archive" --to-d1-sql "$sql" ${drop[@]+"${drop[@]}"} ${skip[@]+"${skip[@]}"}
# Every --to-d1-sql run writes a `links` row with a fresh nonce (ruling T6-3): finding exactly that
# nonce in D1 afterwards proves the import ran. (The generation, max(backup's + 1, now), can repeat.)
nonce=$(grep -o "^INSERT INTO \"settings\" .* VALUES ('links', '{[^']*\"nonce\":\"[0-9a-f-]*\"" "$sql" |
  sed 's/.*"nonce":"//; s/"$//' || true)
if [ "$(printf '%s\n' "$nonce" | grep -c .)" != 1 ]; then
  echo "error: no email-link row found in $sql; nothing was imported." >&2
  exit 1
fi
if ! "${wrangler[@]}" d1 execute "$db" "$target" --config "$config" --file "$sql"; then
  import_failed "the import failed"
fi

echo "== 6. checking the import" >&2
rows=$(row_count) || import_failed "the database could not be read after the import"
stored=$(links_nonce) || import_failed "the database could not be read after the import"
# More is fine: on a live Worker, sign-ins and new tickets can arrive right after the import.
if [ "$rows" -lt "$want_rows" ]; then
  import_failed "after the import the database has $rows users and tickets, the backup $want_rows (was the import declined?)"
fi
if [ "$stored" != "$nonce" ]; then
  import_failed "the email-link row is not the imported one (nonce ${stored:-none}, expected $nonce; was the import declined?)"
fi
echo "restored $archive into $db ($target)" >&2
