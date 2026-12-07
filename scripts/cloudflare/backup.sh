#!/usr/bin/env bash
# Backs up the D1 database of a Cloudflare Workers deployment into a regular sub2api-ticket backup
# (the same archive as the in-app backup), without Worker limits: `wrangler d1 export`, then
# `sub2api-ticket backup --from-d1-export`.
#
# Usage: scripts/cloudflare/backup.sh <out.tar.gz> [--with-attachments]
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
#   STORAGE_DRIVER=s3 and S3_*  needed with --with-attachments: R2 through its S3 API
# Relative paths are relative to the current directory (defaults: the repository root).
#
# NOTE: while `wrangler d1 export` runs, D1 blocks other requests to this database. Run it off-peak.
set -euo pipefail

usage() {
  echo "usage: $0 <out.tar.gz> [--with-attachments]" >&2
  exit 1
}

out=''
with=()
for arg in "$@"; do
  case "$arg" in
    --with-attachments) with=(--with-attachments) ;;
    -*) echo "error: unknown option $arg" >&2; usage ;;
    *)
      if [ -n "$out" ]; then usage; fi
      out=$arg
      ;;
  esac
done
if [ -z "$out" ]; then usage; fi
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

# The export holds every row (sealed secrets included): a private temporary directory, removed on exit.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

echo "== exporting $db ($target); D1 blocks other requests to it until the export ends" >&2
"${wrangler[@]}" d1 export "$db" "$target" --config "$config" --output "$work/export.sql"
# wrangler exits 0 when its confirmation prompt is declined: no export, no backup.
if [ ! -s "$work/export.sql" ]; then
  echo "error: wrangler d1 export wrote no data (was the export declined?); no backup was written." >&2
  exit 1
fi

echo "== writing $out" >&2
"${cli[@]}" backup --out "$out" --from-d1-export "$work/export.sql" ${with[@]+"${with[@]}"}
