#!/usr/bin/env bash
# Self-test of backup.sh and restore.sh against a local D1 only (D1_TARGET=--local, a throwaway
# wrangler state directory): never touches a Cloudflare account. Run from anywhere after
# `pnpm install`; it builds the command line and its test helper itself (no web build needed).
#
#   seed data set (test/fixtures/seed-dataset.ts) → SQLite → `sub2api-ticket backup`
#   → restore.sh into the local D1: wrong APP_SECRET: exit 4 before D1 is touched; empty D1: ok;
#     again without --force: exit 2, D1 unchanged; with --force: replaced
#   → a declined import (a wrapper wrangler that exits 0 doing nothing) is caught: exit 1
#   → backup.sh (d1 export + backup --from-d1-export); a declined export is caught: exit 1
#   → `restore --check`: exit 0 and the report's row counts equal the seed's
#   → restore into SQLite: the same data as the seed (links row aside, its generation raised)
#   → a sign-in right after the import (one more user) passes; a backup with a future links
#     generation restored twice: same generation, both imports verified (nonce)
#   → a backup with attachments and no STORAGE_DRIVER: exit 1, D1 unchanged; --skip-attachments: ok
#   → a (simulated: --remote mapped to --local) remote D1 holding 25,000 extra audit rows: the
#     import is estimated above 90,000 rows written and refused (exit 1, D1 unchanged);
#     --allow-large imports it and saves the (faked) Time Travel bookmark
#   → in a release-bundle layout the scripts use the bundle's wrangler.jsonc without WRANGLER_CONFIG
#   → restore.sh refusals that leave D1 unchanged (d1_migrations compared before and after):
#     a non-empty D1 behind the command line without --force (exit 2, nothing migrated) and a D1
#     ahead of it (exit 1); and a deployment whose migrations end before the command line's (exit 1).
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

real_wrangler="$server/node_modules/.bin/wrangler"
# d1 <config> <sql>: one query on a local D1 (JSON on stdout).
d1() { "$real_wrangler" d1 execute DB --local --config "$1" --json --command "$2" 2>/dev/null; }
# rows_of <config> <sql>: the result rows as one JSON line.
rows_of() {
  d1 "$1" "$2" |
    node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>process.stdout.write(JSON.stringify(JSON.parse(s)[0].results)))'
}
migrations_of() { rows_of "$1" "SELECT name FROM d1_migrations ORDER BY id"; }
users_of() { rows_of "$1" "SELECT id FROM users ORDER BY id"; }

# Copies of the scripts outside the checkout, so they take `wrangler` from PATH: a wrapper that
# runs the real wrangler, except for `d1 export` and `d1 execute --file` with
#   TEST_WRANGLER=declined    like a declined "Ok to proceed?" prompt (wrangler 4.171 then exits 0
#                             having done nothing; the export leaves an empty file);
#   TEST_WRANGLER=live-write  the import, then a sign-in on the live Worker (one more user);
#   TEST_WRANGLER=remote      every --remote runs --local; `d1 time-travel info` is faked.
mkdir -p "$work/declined/scripts" "$work/declined/bin"
cp -R "$scripts" "$work/declined/scripts/cloudflare"
cat >"$work/declined/bin/wrangler" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
mode=${TEST_WRANGLER:-}
# TEST_WRANGLER=remote: a remote D1 played by the local one; Time Travel answers a fixed bookmark.
if [ "$mode" = remote ]; then
  if [ "${1:-} ${2:-} ${3:-}" = "d1 time-travel info" ]; then
    echo '{"bookmark":"selftest-bookmark"}'
    exit 0
  fi
  args=()
  for a in "$@"; do
    if [ "$a" = --remote ]; then args+=(--local); else args+=("$a"); fi
  done
  exec "$REAL_WRANGLER" "${args[@]}"
fi
if [ "$mode" = declined ] && [ "${1:-} ${2:-}" = "d1 export" ]; then
  while [ $# -gt 0 ]; do
    if [ "$1" = --output ]; then : >"$2"; fi
    shift
  done
  echo "(test wrangler: export declined)" >&2
  exit 0
fi
if [ "${1:-} ${2:-}" = "d1 execute" ]; then
  for a in "$@"; do
    if [ "$a" = --file ] && [ "$mode" = declined ]; then
      echo "(test wrangler: import declined)" >&2
      exit 0
    fi
    if [ "$a" = --file ] && [ "$mode" = live-write ]; then
      "$REAL_WRANGLER" "$@"
      "$REAL_WRANGLER" d1 execute DB --local --config "$WRANGLER_CONFIG" --command \
        "INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status, created_at,
          updated_at) VALUES ('live-u', 777777, 'live@x.com', 'live', 'user', 'active', 1, 1)" >/dev/null
      echo "(test wrangler: a user signed in right after the import)" >&2
      exit 0
    fi
  done
fi
exec "$REAL_WRANGLER" "$@"
EOF
chmod +x "$work/declined/bin/wrangler"
declined() { PATH="$work/declined/bin:$PATH" REAL_WRANGLER="$real_wrangler" TEST_WRANGLER=declined "$@"; }
live_write() { PATH="$work/declined/bin:$PATH" REAL_WRANGLER="$real_wrangler" TEST_WRANGLER=live-write "$@"; }
remote() { PATH="$work/declined/bin:$PATH" REAL_WRANGLER="$real_wrangler" TEST_WRANGLER=remote D1_TARGET=--remote "$@"; }
plain_wrangler() { PATH="$work/declined/bin:$PATH" REAL_WRANGLER="$real_wrangler" TEST_WRANGLER='' "$@"; }
links_of() { rows_of "$1" "SELECT value_json FROM settings WHERE key = 'links'"; }

step "restore.sh with another APP_SECRET: exit 4, D1 untouched"
APP_SECRET=another-secret-another-secret-0123456789 \
  expect_exit 4 bash "$scripts/restore.sh" "$work/seed.tar.gz"
if [ -e "$work/d1/.wrangler" ]; then fail "restore.sh touched D1 before checking APP_SECRET"; fi

step "restore.sh with a declined import into an empty D1: exit 1"
expect_exit 1 declined bash "$work/declined/scripts/cloudflare/restore.sh" "$work/seed.tar.gz" 2>"$work/err"
grep -q 'has 0 users and tickets, the backup' "$work/err" || fail "no row-count error: $(cat "$work/err")"

step "restore.sh into an empty local D1"
bookmarks() { find . -maxdepth 1 -name 'restore-bookmark-*.txt' | wc -l; }
before=$(bookmarks)
expect_exit 0 bash "$scripts/restore.sh" "$work/seed.tar.gz" >/dev/null
if [ "$(bookmarks)" != "$before" ]; then fail "a --local restore wrote a Time Travel bookmark file"; fi

step "restore.sh again without --force: exit 2"
expect_exit 2 bash "$scripts/restore.sh" "$work/seed.tar.gz"

step "restore.sh --force"
expect_exit 0 bash "$scripts/restore.sh" "$work/seed.tar.gz" --force >/dev/null

step "restore.sh --force with a declined import over the same data: exit 1 (links nonce)"
expect_exit 1 declined bash "$work/declined/scripts/cloudflare/restore.sh" "$work/seed.tar.gz" --force 2>"$work/err"
grep -q 'email-link row is not the imported one' "$work/err" || fail "no nonce error: $(cat "$work/err")"

step "restore.sh of a backup with attachments, no STORAGE_DRIVER: exit 1, D1 unchanged"
node "$tool" blobs "$work/seed.db" "$work/blobs"
DB_DRIVER=sqlite SQLITE_PATH="$work/seed.db" STORAGE_DRIVER=local STORAGE_DIR="$work/blobs" \
  "${cli[@]}" backup --out "$work/att.tar.gz" --with-attachments >/dev/null
d1 "$WRANGLER_CONFIG" "INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role,
  status, created_at, updated_at) VALUES ('marker-u', 888888, 'm@x.com', 'm', 'user', 'active', 1, 1)" >/dev/null
before="$(migrations_of "$WRANGLER_CONFIG") $(users_of "$WRANGLER_CONFIG")"
expect_exit 1 bash "$scripts/restore.sh" "$work/att.tar.gz" --force 2>"$work/err"
grep -q 'STORAGE_DRIVER is not set' "$work/err" || fail "no attachments error: $(cat "$work/err")"
if [ "$(migrations_of "$WRANGLER_CONFIG") $(users_of "$WRANGLER_CONFIG")" != "$before" ]; then
  fail "restore.sh changed D1 before refusing a backup with attachments"
fi

step "restore.sh --skip-attachments of the same backup"
expect_exit 0 bash "$scripts/restore.sh" "$work/att.tar.gz" --force --skip-attachments >/dev/null
if users_of "$WRANGLER_CONFIG" | grep -q '"marker-u"'; then fail "the --skip-attachments restore did not import"; fi

step "restore.sh --force into a (simulated) remote D1 with 25,000 extra audit rows: refused, D1 unchanged"
d1 "$WRANGLER_CONFIG" "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 25000)
  INSERT INTO audit_logs (id, action, target_type, target_id, created_at)
  SELECT 'bulk-' || x, 'ticket.update', 'ticket', 'x', 1 FROM n" >/dev/null
audit_of() { rows_of "$1" "SELECT count(*) AS n FROM audit_logs"; }
bulk=$(audit_of "$WRANGLER_CONFIG")
before="$(migrations_of "$WRANGLER_CONFIG") $bulk"
expect_exit 1 remote bash "$work/declined/scripts/cloudflare/restore.sh" "$work/seed.tar.gz" --force 2>"$work/err"
grep -q 'allows 100,000 rows written per day' "$work/err" || fail "no rows-written refusal: $(cat "$work/err")"
grep -q -- '--allow-large' "$work/err" || fail "the refusal does not name --allow-large: $(cat "$work/err")"
if [ "$(migrations_of "$WRANGLER_CONFIG") $(audit_of "$WRANGLER_CONFIG")" != "$before" ]; then
  fail "restore.sh changed D1 before refusing a large import"
fi

step "restore.sh --force --allow-large into the (simulated) remote D1"
mkdir -p "$work/remote-cwd"
(
  cd "$work/remote-cwd"
  SUB2API_TICKET_CLI="node $root/packages/server/dist/cli.js" \
    expect_exit 0 remote bash "$work/declined/scripts/cloudflare/restore.sh" "$work/seed.tar.gz" --force --allow-large >/dev/null
)
grep -q '^selftest-bookmark$' "$work"/remote-cwd/restore-bookmark-*.txt || fail "no bookmark file"
if [ "$(audit_of "$WRANGLER_CONFIG")" = "$bulk" ]; then
  fail "the --allow-large import did not replace the audit rows"
fi

step "in a release-bundle layout, the scripts use the bundle's wrangler.jsonc"
bundle="$work/bundle"
wrangler_dir "$bundle" "$server/migrations"
mkdir -p "$bundle/scripts" "$bundle/cli"
cp -R "$scripts" "$bundle/scripts/cloudflare"
ln -s "$server/dist" "$bundle/cli/dist"
ln -s "$server/node_modules" "$bundle/cli/node_modules"
(
  cd "$work"
  unset WRANGLER_CONFIG
  expect_exit 0 plain_wrangler bash "$bundle/scripts/cloudflare/restore.sh" "$work/seed.tar.gz" >/dev/null
)
users_of "$bundle/wrangler.jsonc" | grep -q '"rt-u0"' || fail "the bundle's D1 was not restored"

step "backup.sh"
expect_exit 0 bash "$scripts/backup.sh" "$work/d1.tar.gz" >/dev/null
dialect=$(tar -xzf "$work/d1.tar.gz" -O manifest.json |
  node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>process.stdout.write(JSON.parse(s).source.dialect))')
if [ "$dialect" != d1 ]; then fail "backup.sh wrote source.dialect '$dialect', not d1"; fi

step "backup.sh with a declined export: exit 1, no backup"
expect_exit 1 declined bash "$work/declined/scripts/cloudflare/backup.sh" "$work/declined.tar.gz" 2>"$work/err"
grep -q 'wrote no data' "$work/err" || fail "no export error: $(cat "$work/err")"
if [ -e "$work/declined.tar.gz" ]; then fail "backup.sh wrote a backup from an empty export"; fi

step "restore --check of the D1 backup; row counts equal the seed's"
"${cli[@]}" restore "$work/d1.tar.gz" --check >"$work/report.json"
node "$tool" counts "$work/seed.db" "$work/report.json"

step "restore of the D1 backup into SQLite equals the seed"
DB_DRIVER=sqlite SQLITE_PATH="$work/restored.db" "${cli[@]}" restore "$work/d1.tar.gz" >/dev/null
node "$tool" compare "$work/seed.db" "$work/restored.db"

step "restore.sh --force with a sign-in right after the import: more users than the backup is fine"
expect_exit 0 live_write bash "$work/declined/scripts/cloudflare/restore.sh" "$work/seed.tar.gz" --force >/dev/null
users_of "$WRANGLER_CONFIG" | grep -q '"live-u"' || fail "the live sign-in did not happen"

step "the same backup restored twice with the same links generation: both imports verified"
# A links generation in the future (e.g. the repair margin): max(backup's + 1, now) is then the
# same on every restore of this backup, so only the nonce tells the two imports apart.
d1 "$WRANGLER_CONFIG" "UPDATE settings SET value_json =
  '{\"generation\":4102444800000,\"nonce\":\"00000000-0000-4000-8000-0000000000ff\"}'
  WHERE key = 'links'" >/dev/null
expect_exit 0 bash "$scripts/backup.sh" "$work/future.tar.gz" >/dev/null
expect_exit 0 bash "$scripts/restore.sh" "$work/future.tar.gz" --force >/dev/null
first=$(links_of "$WRANGLER_CONFIG")
expect_exit 0 bash "$scripts/restore.sh" "$work/future.tar.gz" --force >/dev/null
second=$(links_of "$WRANGLER_CONFIG")
gen() { node -e 'process.stdout.write(String(JSON.parse(JSON.parse(process.argv[1])[0].value_json).generation))' "$1"; }
if [ "$(gen "$first")" != 4102444800001 ] || [ "$(gen "$second")" != 4102444800001 ]; then
  fail "expected generation 4102444800001 twice: $first / $second"
fi
if [ "$first" = "$second" ]; then fail "the second restore did not write a new links row"; fi

step "restore.sh with a deployment whose migrations end before the command line's: exit 1"
mkdir -p "$work/old-migrations/sqlite"
for f in "$server"/migrations/sqlite/*.sql; do cp "$f" "$work/old-migrations/sqlite/"; done
newest=$(find "$work/old-migrations/sqlite" -name '*.sql' | sort | tail -n 1)
rm "$newest"
wrangler_dir "$work/d1-old" "$work/old-migrations"
old="$work/d1-old/wrangler.jsonc"
WRANGLER_CONFIG="$old" expect_exit 1 bash "$scripts/restore.sh" "$work/seed.tar.gz" 2>"$work/err"
grep -q 'after its migrations the D1 database is at' "$work/err" || fail "no schema error: $(cat "$work/err")"

step "restore.sh on a non-empty D1 behind the command line, without --force: exit 2, nothing migrated"
d1 "$old" "INSERT INTO users (id, sub2api_user_id, email, username, sub2api_role, status,
  created_at, updated_at) VALUES ('old-u', 1, 'old@x.com', 'old', 'user', 'active', 1, 1)" >/dev/null
# the deployment is now the command line's version: its migrations directory has them all
rm "$work/d1-old/migrations"
ln -s "$server/migrations" "$work/d1-old/migrations"
before=$(migrations_of "$old")
WRANGLER_CONFIG="$old" expect_exit 2 bash "$scripts/restore.sh" "$work/seed.tar.gz"
if [ "$(migrations_of "$old")" != "$before" ]; then fail "restore.sh migrated D1 before refusing it"; fi
if [ "$(users_of "$old")" != '[{"id":"old-u"}]' ]; then fail "restore.sh changed the refused D1"; fi

step "restore.sh --force on a D1 ahead of the command line: exit 1, D1 unchanged"
d1 "$WRANGLER_CONFIG" "INSERT INTO d1_migrations (name) VALUES ('9999_future.sql')" >/dev/null
before="$(migrations_of "$WRANGLER_CONFIG") $(users_of "$WRANGLER_CONFIG")"
expect_exit 1 bash "$scripts/restore.sh" "$work/seed.tar.gz" --force 2>"$work/err"
grep -q "at migration '9999_future.sql'" "$work/err" || fail "no ahead error: $(cat "$work/err")"
if [ "$(migrations_of "$WRANGLER_CONFIG") $(users_of "$WRANGLER_CONFIG")" != "$before" ]; then
  fail "restore.sh changed a D1 that is ahead of it"
fi

step "passed"
