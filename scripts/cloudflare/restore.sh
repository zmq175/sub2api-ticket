#!/usr/bin/env bash
# Restores a sub2api-ticket backup into the D1 database of a Cloudflare Workers deployment.
#
# Usage: scripts/cloudflare/restore.sh <backup.tar.gz> [--force] [--drop-secrets]
#
#   --force         replace a database that already has users or tickets (otherwise exit 2)
#   --drop-secrets  restore with a different APP_SECRET: the stored secrets are dropped
#
# Environment:
#   APP_SECRET          the Worker's APP_SECRET (required)
#   D1_DATABASE         the D1 database, binding or database name (default: DB)
#   WRANGLER_CONFIG     the deployment's wrangler config (default: packages/server/wrangler.jsonc)
#   D1_TARGET           --remote (default) or --local
#   SUB2API_TICKET_CLI  how to run the command line (default: node packages/server/dist/cli.js;
#                       split on spaces)
#   STORAGE_DRIVER=s3 and S3_*  restore the attachments into R2 through its S3 API; without
#                       STORAGE_DRIVER the attachments are skipped (with a warning)
# Relative paths are relative to the current directory (defaults: the repository root).
#
# Order of work:
#   0. the command line checks the whole backup and APP_SECRET (`restore --check`); D1 is untouched
#      when this fails (exit 3: damaged or too new, exit 4: other APP_SECRET);
#   1. `wrangler d1 migrations apply`;
#   2. the database's newest migration must be the command line's: otherwise exit 1 (deploy the
#      same version first);
#   3. a database with users or tickets is refused without --force (exit 2);
#   4. --remote: the current D1 Time Travel bookmark is printed and saved to
#      restore-bookmark-<time>.txt (--local has no Time Travel: skipped with a notice);
#   5. `restore --to-d1-sql` (which also restores attachments when STORAGE_DRIVER is set), then
#      `wrangler d1 execute --file`.
# There is no automatic rollback: a failed import can leave the database half imported. The script
# then exits non-zero and prints the `wrangler d1 time-travel restore` command that returns the
# database to the bookmark of step 4. It never runs that command itself.
set -euo pipefail

usage() {
  echo "usage: $0 <backup.tar.gz> [--force] [--drop-secrets]" >&2
  exit 1
}

archive=''
force=0
drop=()
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    --drop-secrets) drop=(--drop-secrets) ;;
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
config=${WRANGLER_CONFIG:-packages/server/wrangler.jsonc}
target=${D1_TARGET:---remote}
case "$target" in
  --remote | --local) ;;
  *) echo "error: D1_TARGET must be --remote or --local, not '$target'" >&2; exit 1 ;;
esac
read -r -a cli <<<"${SUB2API_TICKET_CLI:-node packages/server/dist/cli.js}"

# The checkout's pinned wrangler when there is one, otherwise wrangler on PATH.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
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

# d1_value <sql> <column>: one value of the first row of a query.
d1_value() {
  local out
  out=$("${wrangler[@]}" d1 execute "$db" "$target" --config "$config" --json --command "$1")
  json_field "0.results.0.$2" <<<"$out"
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "== 0. checking the backup and APP_SECRET" >&2
report=$("${cli[@]}" restore "$archive" --check ${drop[@]+"${drop[@]}"})
expected=$(json_field targetMigration <<<"$report")

echo "== 1. applying the D1 migrations ($db $target)" >&2
"${wrangler[@]}" d1 migrations apply "$db" "$target" --config "$config"

echo "== 2. checking the D1 schema" >&2
latest=$(d1_value "SELECT name FROM d1_migrations ORDER BY name DESC LIMIT 1" name || true)
if [ "$latest" != "$expected" ]; then
  echo "error: the D1 database is at migration '${latest:-none}', this command line at '$expected'." >&2
  echo "Deploy the same version as this command line first (or use the command line of the deployed version)." >&2
  exit 1
fi

echo "== 3. checking that the database is empty" >&2
rows=$(d1_value "SELECT (SELECT count(*) FROM users) + (SELECT count(*) FROM tickets) AS n" n)
if [ "$rows" != 0 ] && [ "$force" != 1 ]; then
  echo "error: the D1 database already has $rows users and tickets; add --force to replace everything in it." >&2
  exit 2
fi

bookmark=''
if [ "$target" = --remote ]; then
  echo "== 4. recording a D1 Time Travel bookmark" >&2
  info=$("${wrangler[@]}" d1 time-travel info "$db" --config "$config" --json)
  bookmark=$(json_field bookmark <<<"$info")
  rollback="wrangler d1 time-travel restore $db --bookmark=$bookmark --config $config"
  file="restore-bookmark-$(date -u +%Y%m%d-%H%M%S).txt"
  printf '%s\n# before restoring %s; to return to it:\n# %s\n' "$bookmark" "$archive" "$rollback" >"$file"
  echo "bookmark before the import: $bookmark (saved to $file)" >&2
else
  echo "== 4. D1_TARGET=--local has no Time Travel: no bookmark is recorded" >&2
fi

echo "== 5. importing" >&2
sql="$work/restore.sql"
"${cli[@]}" restore "$archive" --to-d1-sql "$sql" ${drop[@]+"${drop[@]}"}
if ! "${wrangler[@]}" d1 execute "$db" "$target" --config "$config" --file "$sql"; then
  echo "error: the import failed; the D1 database may be left half imported." >&2
  if [ -n "$bookmark" ]; then
    echo "Check the situation; to return the database to the moment before the import, run:" >&2
    echo "  $rollback" >&2
    echo "(this script never runs it for you)" >&2
  else
    echo "Fix the cause and run this script again with --force." >&2
  fi
  exit 1
fi
echo "restored $archive into $db ($target)" >&2
