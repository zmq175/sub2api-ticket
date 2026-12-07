#!/usr/bin/env bash
# Self-test of backup.sh and restore.sh against a local D1 only (D1_TARGET=--local, a throwaway
# wrangler state directory): never touches a Cloudflare account. Run from anywhere after
# `pnpm install`; it builds the command line and its test helper itself (no web build needed).
#
#   seed data set (test/fixtures/seed-dataset.ts) → SQLite → `sub2api-ticket backup`
#   → restore.sh into the local D1 (wrong APP_SECRET: exit 4 before D1 is touched; again without
#     --force: exit 2; with --force: replaced) → backup.sh (d1 export + backup --from-d1-export)
#   → `restore --check`: exit 0 and the report's row counts equal the seed's
#   → restore into SQLite: the same data as the seed (links row aside, its generation raised)
#   and restore.sh refuses a D1 whose schema is older than the command line (exit 1).
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
server="$root/packages/server"
scripts="$root/scripts/cloudflare"
cd "$root"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Local only: a placeholder database id, no account credentials, no telemetry.
unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_KEY CLOUDFLARE_EMAIL
unset SUB2API_TICKET_CLI STORAGE_DRIVER
export WRANGLER_SEND_METRICS=false
export D1_TARGET=--local D1_DATABASE=DB
export APP_SECRET=selftest-secret-selftest-secret-0123456789

step() { printf '\n== selftest: %s\n' "$*" >&2; }
fail() {
  echo "selftest FAILED: $*" >&2
  exit 1
}
# expect_exit <code> <command...>: runs the command, which must exit with <code>.
expect_exit() {
  local want=$1 rc=0
  shift
  "$@" || rc=$?
  if [ "$rc" != "$want" ]; then fail "expected exit $want, got $rc: $*"; fi
}
# A copy of the deployment's wrangler config in its own directory, so the local D1 state
# (<dir>/.wrangler/state) is new and private; $2 is its migrations directory.
wrangler_dir() {
  mkdir -p "$1"
  cp "$server/wrangler.jsonc" "$1/wrangler.jsonc"
  ln -s "$2" "$1/migrations"
}

step "building the command line and the test helper"
(cd "$server" && ./node_modules/.bin/tsup --silent)
(cd "$server" && ./node_modules/.bin/tsup --config test/selftest/tsup.config.ts --silent)
tool="$server/node_modules/.cache/sub2api-ticket-selftest/tool.js"
cli=(node packages/server/dist/cli.js)

step "seed archive"
node "$tool" seed "$server/migrations/sqlite" "$work/seed.db"
DB_DRIVER=sqlite SQLITE_PATH="$work/seed.db" "${cli[@]}" backup --out "$work/seed.tar.gz" >/dev/null

wrangler_dir "$work/d1" "$server/migrations"
export WRANGLER_CONFIG="$work/d1/wrangler.jsonc"

step "restore.sh with another APP_SECRET: exit 4, D1 untouched"
APP_SECRET=another-secret-another-secret-0123456789 \
  expect_exit 4 bash "$scripts/restore.sh" "$work/seed.tar.gz"
if [ -e "$work/d1/.wrangler" ]; then fail "restore.sh touched D1 before checking APP_SECRET"; fi

step "restore.sh into an empty local D1"
bookmarks() { find . -maxdepth 1 -name 'restore-bookmark-*.txt' | wc -l; }
before=$(bookmarks)
expect_exit 0 bash "$scripts/restore.sh" "$work/seed.tar.gz" >/dev/null
if [ "$(bookmarks)" != "$before" ]; then fail "a --local restore wrote a Time Travel bookmark file"; fi

step "restore.sh again without --force: exit 2"
expect_exit 2 bash "$scripts/restore.sh" "$work/seed.tar.gz"

step "restore.sh --force"
expect_exit 0 bash "$scripts/restore.sh" "$work/seed.tar.gz" --force >/dev/null

step "backup.sh"
expect_exit 0 bash "$scripts/backup.sh" "$work/d1.tar.gz" >/dev/null
dialect=$(tar -xzf "$work/d1.tar.gz" -O manifest.json |
  node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>process.stdout.write(JSON.parse(s).source.dialect))')
if [ "$dialect" != d1 ]; then fail "backup.sh wrote source.dialect '$dialect', not d1"; fi

step "restore --check of the D1 backup; row counts equal the seed's"
"${cli[@]}" restore "$work/d1.tar.gz" --check >"$work/report.json"
node "$tool" counts "$work/seed.db" "$work/report.json"

step "restore of the D1 backup into SQLite equals the seed"
DB_DRIVER=sqlite SQLITE_PATH="$work/restored.db" "${cli[@]}" restore "$work/d1.tar.gz" >/dev/null
node "$tool" compare "$work/seed.db" "$work/restored.db"

step "restore.sh refuses a D1 at an older schema than the command line: exit 1"
mkdir "$work/old-migrations"
for f in "$server"/migrations/sqlite/*.sql; do cp "$f" "$work/old-migrations/"; done
newest=$(find "$work/old-migrations" -name '*.sql' | sort | tail -n 1)
rm "$newest"
mkdir "$work/old-migrations-root"
ln -s "$work/old-migrations" "$work/old-migrations-root/sqlite"
wrangler_dir "$work/d1-old" "$work/old-migrations-root"
WRANGLER_CONFIG="$work/d1-old/wrangler.jsonc" \
  expect_exit 1 bash "$scripts/restore.sh" "$work/seed.tar.gz"

step "passed"
