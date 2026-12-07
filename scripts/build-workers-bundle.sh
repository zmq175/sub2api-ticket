#!/usr/bin/env bash
# Build the standalone Cloudflare Workers bundle attached to each GitHub release.
#
#   scripts/build-workers-bundle.sh <out.tar.gz>
#
# The archive holds one top-level directory named after <out> (without .tar.gz) containing:
#   worker/index.js   the Worker, already bundled (`wrangler deploy --dry-run --outdir`)
#   web/              the built web app (static assets)
#   migrations/       the D1 (SQLite) migrations
#   scripts/cloudflare/  backup.sh and restore.sh (when present in this checkout)
#   cli/              the `sub2api-ticket` command line the scripts run: dist/cli.js (built here),
#                     migrations/ (sqlite, postgres) and a package.json pinning the packages
#                     dist/cli.js imports; `npm install --omit=dev --prefix cli` installs them once
#   wrangler.jsonc    the repository config with main, no_bundle, assets.directory and the D1
#                     migrations_dir pointed at the files above; everything else kept as is
#   LICENSE
# Unpacked, it deploys with `wrangler deploy` and no repository checkout or node_modules; backup.sh
# and restore.sh run the bundled command line (after the npm install above), no checkout either.
#
# Needs `pnpm install` and the web build (`pnpm --filter @sub2api-ticket/web build`); builds the
# command line itself (tsup). Only runs `wrangler deploy --dry-run`: it never contacts a Cloudflare
# account.
set -euo pipefail

if [ "$#" -ne 1 ] || [[ "$1" != *.tar.gz ]]; then
  echo "usage: $0 <out.tar.gz>" >&2
  exit 2
fi

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
mkdir -p "$(dirname "$1")"
out="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
name=$(basename "$out" .tar.gz)

# The root config (Deploy button) is the source; packages/server's until the root one exists.
config="$root/wrangler.jsonc"
if [ ! -f "$config" ]; then config="$root/packages/server/wrangler.jsonc"; fi
wrangler="$root/packages/server/node_modules/.bin/wrangler"
tsup="$root/packages/server/node_modules/.bin/tsup"
for tool in "$wrangler" "$tsup"; do
  if [ ! -x "$tool" ]; then
    echo "$(basename "$tool") not found at $tool: run pnpm install first" >&2
    exit 1
  fi
done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
stage="$work/$name"
mkdir -p "$stage"

echo "Building the Worker from $config" >&2
"$wrangler" deploy --dry-run --config "$config" --outdir "$work/build" >&2

# Read the JSONC config (comments and trailing commas removed), copy what it points at into the
# stage and write the rewritten wrangler.jsonc next to it.
node - "$config" "$work/build" "$stage" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const [configPath, buildDir, stage] = process.argv.slice(2)

// JSONC -> JSON: drop line and block comments, then trailing commas; never inside strings.
function stripJsonc(text) {
  const scan = (src, onCode) => {
    let out = ''
    for (let i = 0; i < src.length; ) {
      if (src[i] === '"') {
        let j = i + 1
        while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1
        out += src.slice(i, j + 1)
        i = j + 1
      } else {
        const r = onCode(src, i)
        out += r.text
        i = r.next
      }
    }
    return out
  }
  const noComments = scan(text, (s, i) => {
    if (s.startsWith('//', i)) {
      const nl = s.indexOf('\n', i)
      return { text: '', next: nl < 0 ? s.length : nl }
    }
    if (s.startsWith('/*', i)) {
      const end = s.indexOf('*/', i + 2)
      if (end < 0) throw new Error('unterminated /* comment')
      return { text: '', next: end + 2 }
    }
    return { text: s[i], next: i + 1 }
  })
  return scan(noComments, (s, i) =>
    s[i] === ',' && /^\s*[}\]]/.test(s.slice(i + 1)) ? { text: '', next: i + 1 } : { text: s[i], next: i + 1 },
  )
}

const configDir = path.dirname(configPath)
const config = JSON.parse(stripJsonc(fs.readFileSync(configPath, 'utf8')))
const fail = (msg) => {
  console.error(`build-workers-bundle: ${msg}`)
  process.exit(1)
}
if (!config.main) fail('the config has no main')
if (!config.assets?.directory) fail('the config has no assets.directory')
if (!config.d1_databases?.length) fail('the config has no d1_databases')

// The dry run writes one module named after main (e.g. worker.js) plus a source map and a README.
const entry = `${path.basename(config.main, path.extname(config.main))}.js`
const modules = fs.readdirSync(buildDir).filter((f) => /\.(m?js|cjs|wasm)$/.test(f))
if (modules.length !== 1 || modules[0] !== entry)
  fail(`expected only ${entry} in the build output, got: ${modules.join(', ')}`)
// The source map is left out (it carries build-machine paths and is not uploaded without
// upload_source_maps), so the reference to it goes too.
const code = fs
  .readFileSync(path.join(buildDir, entry), 'utf8')
  .replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n')
fs.mkdirSync(path.join(stage, 'worker'))
fs.writeFileSync(path.join(stage, 'worker', 'index.js'), code)

fs.cpSync(path.resolve(configDir, config.assets.directory), path.join(stage, 'web'), {
  recursive: true,
})
const migrationDirs = new Set(
  config.d1_databases.map((d) => path.resolve(configDir, d.migrations_dir ?? 'migrations')),
)
if (migrationDirs.size !== 1) fail('every D1 database must use the same migrations_dir')
fs.cpSync([...migrationDirs][0], path.join(stage, 'migrations'), { recursive: true })

// $schema points into the repository's node_modules, which the bundle does not have.
delete config.$schema
config.main = 'worker/index.js'
config.no_bundle = true
config.assets.directory = 'web'
for (const d of config.d1_databases) d.migrations_dir = 'migrations'
const header = [
  `// Generated by scripts/build-workers-bundle.sh from ${path.basename(configPath)} of sub2api-ticket.`,
  '// The Worker is prebuilt (worker/index.js, no_bundle). Set vars and bindings, then run',
  '// `wrangler d1 migrations apply DB --remote && wrangler deploy` in this directory.',
  '// Backup / restore: `npm install --omit=dev --prefix cli` once, then',
  '// `WRANGLER_CONFIG=wrangler.jsonc scripts/cloudflare/backup.sh` (or restore.sh) in this directory.',
  '',
].join('\n')
fs.writeFileSync(path.join(stage, 'wrangler.jsonc'), `${header}${JSON.stringify(config, null, 2)}\n`)
NODE

if [ -d "$root/scripts/cloudflare" ]; then
  mkdir -p "$stage/scripts"
  cp -R "$root/scripts/cloudflare" "$stage/scripts/cloudflare"
  # The self-test builds from a checkout (packages/server); it cannot run in the bundle.
  rm -f "$stage/scripts/cloudflare/selftest-local.sh"
else
  echo "warning: scripts/cloudflare is missing; the bundle has no backup / restore scripts" >&2
fi

echo "Building the command line" >&2
(cd "$root/packages/server" && "$tsup" --silent)

# cli/: dist/cli.js and migrations/ keep their places relative to each other, as in packages/server
# (the command line finds its migrations at ../migrations from dist/). Its imports that are not
# inlined (better-sqlite3 is native, so it is installed on the machine that runs it) are pinned in
# package.json to the versions this checkout built and tested with.
node - "$root" "$stage/cli" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const { isBuiltin } = require('node:module')
const [root, out] = process.argv.slice(2)
const server = path.join(root, 'packages', 'server')
const fail = (msg) => {
  console.error(`build-workers-bundle: ${msg}`)
  process.exit(1)
}
const code = fs
  .readFileSync(path.join(server, 'dist', 'cli.js'), 'utf8')
  .replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n')
fs.mkdirSync(path.join(out, 'dist'), { recursive: true })
fs.writeFileSync(path.join(out, 'dist', 'cli.js'), code)
for (const dialect of ['sqlite', 'postgres']) {
  fs.cpSync(path.join(server, 'migrations', dialect), path.join(out, 'migrations', dialect), {
    recursive: true,
  })
}

// Bare specifiers of static and dynamic imports, by package (a/b/c -> a, @s/a/b -> @s/a).
const specifiers = new Set()
for (const m of code.matchAll(/^import\s[^;]*?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm)) {
  const spec = m[1] ?? m[2]
  if (spec.startsWith('.') || isBuiltin(spec)) continue
  specifiers.add(spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/'))
}
if (!specifiers.has('better-sqlite3')) fail('dist/cli.js does not import better-sqlite3')
const dependencies = {}
for (const name of [...specifiers].sort()) {
  const manifest = path.join(server, 'node_modules', name, 'package.json')
  if (!fs.existsSync(manifest)) fail(`dist/cli.js imports ${name}, not installed in packages/server`)
  dependencies[name] = JSON.parse(fs.readFileSync(manifest, 'utf8')).version
}
const serverPkg = JSON.parse(fs.readFileSync(path.join(server, 'package.json'), 'utf8'))
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const pkg = {
  name: 'sub2api-ticket-cli',
  version: serverPkg.version,
  private: true,
  description: 'The sub2api-ticket command line (backup / restore) for scripts/cloudflare',
  type: 'module',
  engines: rootPkg.engines,
  dependencies,
}
fs.writeFileSync(path.join(out, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
NODE

cp "$root/LICENSE" "$stage/LICENSE"

tar -C "$work" -czf "$out" "$name"
echo "$out"
