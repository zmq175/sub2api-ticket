#!/usr/bin/env node
// Print the CHANGELOG.md notes of one version (the section body, without its heading).
//
//   node scripts/release-notes.mjs [--require-date] [--file <CHANGELOG.md>] <X.Y.Z[-rc.N]>
//
// --require-date: the heading must be "## [X.Y.Z] - YYYY-MM-DD". release.yml uses it to refuse a
// tag whose section still says "Unreleased".
// Exit codes: 0 notes printed; 1 no such section, no date (with --require-date) or empty notes;
// 2 usage error.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE =
  'usage: node scripts/release-notes.mjs [--require-date] [--file <CHANGELOG.md>] <X.Y.Z[-rc.N]>'

function fail(code, message) {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

let requireDate = false
let file = join(dirname(fileURLToPath(import.meta.url)), '..', 'CHANGELOG.md')
let version
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (a === '--require-date') requireDate = true
  else if (a === '--file' && i + 1 < args.length) file = args[++i]
  else if (!a.startsWith('-') && version === undefined) version = a
  else fail(2, USAGE)
}
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail(2, USAGE)

const lines = readFileSync(file, 'utf8').split(/\r?\n/)
const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const heading = new RegExp(`^## \\[${escaped}\\](?: - (.*?))?\\s*$`)
const start = lines.findIndex((l) => heading.test(l))
if (start < 0) fail(1, `${file}: no "## [${version}]" section`)

if (requireDate) {
  const suffix = lines[start].match(heading)?.[1] ?? ''
  const date = /^\d{4}-\d{2}-\d{2}$/.test(suffix) ? new Date(`${suffix}T00:00:00Z`) : null
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== suffix) {
    fail(
      1,
      `${file}: "${lines[start].trim()}" has no valid release date; ` +
        `the heading must read "## [${version}] - YYYY-MM-DD" (replace "Unreleased" or fix the date) before tagging v${version}`,
    )
  }
}

// The body ends at the next "## " heading or at the link reference definitions closing the file.
const end = lines.findIndex((l, i) => i > start && (/^## /.test(l) || /^\[[^\]]+\]:\s/.test(l)))
const body = lines
  .slice(start + 1, end < 0 ? lines.length : end)
  .join('\n')
  .trim()
if (!body) fail(1, `${file}: the "## [${version}]" section is empty`)
process.stdout.write(`${body}\n`)
