#!/usr/bin/env node
// Check the user-facing Markdown: every relative link and anchor resolves, every English page under
// docs/ has a Chinese page at the same path under docs/zh-CN/ (and the other way round), and the
// two READMEs link to each other.
//
//   node scripts/check-docs.mjs [--root <dir>]
//
// Checked files: README.md, README.zh-CN.md, SECURITY.md, CONTRIBUTING.md, CHANGELOG.md and
// docs/**/*.md except docs/superpowers/ (internal plans). Anchors match GitHub's heading slugs
// (lowercase, punctuation removed, spaces to hyphens, -1/-2 for repeats) or an explicit
// <a id="…"> / <a name="…">. Links with a scheme (https:, mailto:) are not checked.
// Exit codes: 0 all good; 1 problems found (listed on stderr); 2 usage error.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_FILES = [
  'README.md',
  'README.zh-CN.md',
  'SECURITY.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
]
/** Pages under docs/ that hold both languages in one file, so they have no docs/zh-CN/ twin. */
const BILINGUAL = new Set(['UPGRADING.md'])
/** Root files that must exist (the READMEs are checked by checkReadmes). */
const REQUIRED = ['SECURITY.md', 'CONTRIBUTING.md']
const SKIP_DIRS = new Set(['superpowers'])

let root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--root' && i + 1 < args.length) root = resolve(args[++i])
  else {
    process.stderr.write('usage: node scripts/check-docs.mjs [--root <dir>]\n')
    process.exit(2)
  }
}

const problems = []
const rel = (p) => relative(root, p).split(sep).join('/')

function walk(dir, out) {
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(p, out)
    } else if (e.name.endsWith('.md')) out.push(p)
  }
  return out
}

/** Text outside fenced code blocks, line by line (fenced lines become empty). */
function proseLines(text) {
  const lines = text.split('\n')
  let fence = null
  return lines.map((line) => {
    const m = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null
      return ''
    }
    if (m) {
      fence = m[1]
      return ''
    }
    return line
  })
}

const stripInlineCode = (line) => line.replace(/(`+)[\s\S]*?\1/g, (s) => ' '.repeat(s.length))

/** GitHub's heading slug (github-slugger). */
function slug(heading) {
  const text = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`/g, '')
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-')
}

const anchorCache = new Map()
function anchorsOf(file) {
  let set = anchorCache.get(file)
  if (set) return set
  set = new Set()
  const seen = new Map()
  for (const line of proseLines(readFileSync(file, 'utf8'))) {
    const h = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)
    if (h) {
      const base = slug(h[1])
      const n = seen.get(base) ?? 0
      seen.set(base, n + 1)
      set.add(n === 0 ? base : `${base}-${n}`)
    }
    // An <a id> inside a code span is shown as text, not an anchor.
    for (const a of stripInlineCode(line).matchAll(/<a\s[^>]*\b(?:id|name)\s*=\s*"([^"]+)"/g)) {
      set.add(a[1])
    }
  }
  anchorCache.set(file, set)
  return set
}

/** Relative link targets of one file, with line numbers. */
function linksOf(file) {
  const out = []
  proseLines(readFileSync(file, 'utf8')).forEach((raw, i) => {
    const line = stripInlineCode(raw)
    const push = (t) => out.push({ target: t.trim(), line: i + 1 })
    for (const m of line.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) push(m[1])
    const def = /^ {0,3}\[[^\]]+\]:\s*<?(\S+?)>?(?:\s+"[^"]*")?\s*$/.exec(line)
    if (def) push(def[1])
    for (const m of line.matchAll(/\b(?:href|src)\s*=\s*"([^"]+)"/g)) push(m[1])
  })
  return out.filter(
    ({ target }) => target && !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('//'),
  )
}

function checkLinks(file) {
  for (const { target, line } of linksOf(file)) {
    const where = `${rel(file)}:${line}`
    const hash = target.indexOf('#')
    let pathPart
    let anchor
    try {
      pathPart = decodeURI(hash < 0 ? target : target.slice(0, hash))
      anchor = hash < 0 ? null : decodeURIComponent(target.slice(hash + 1))
    } catch {
      problems.push(`${where}: malformed percent-encoding in link: ${target}`)
      continue
    }
    const dest =
      pathPart === ''
        ? file
        : pathPart.startsWith('/')
          ? join(root, pathPart)
          : resolve(dirname(file), pathPart)
    if (!existsSync(dest)) {
      problems.push(`${where}: link target not found: ${target}`)
      continue
    }
    if (anchor === null || anchor === '') continue
    if (statSync(dest).isDirectory() || !dest.endsWith('.md')) {
      problems.push(`${where}: anchor on a non-Markdown target: ${target}`)
      continue
    }
    if (!anchorsOf(dest).has(anchor)) {
      problems.push(`${where}: anchor #${anchor} not found in ${rel(dest)}`)
    }
  }
}

function checkTranslations() {
  const docs = join(root, 'docs')
  const zh = join(docs, 'zh-CN')
  const en = walk(docs, []).filter((f) => !f.startsWith(zh + sep))
  const cn = walk(zh, [])
  const enRel = new Set(en.map((f) => relative(docs, f).split(sep).join('/')))
  const cnRel = new Set(cn.map((f) => relative(zh, f).split(sep).join('/')))
  for (const p of enRel) {
    if (!BILINGUAL.has(p) && !cnRel.has(p))
      problems.push(`docs/${p}: no Chinese page docs/zh-CN/${p}`)
  }
  for (const p of cnRel) {
    if (!enRel.has(p)) problems.push(`docs/zh-CN/${p}: no English page docs/${p}`)
    if (BILINGUAL.has(p)) problems.push(`docs/zh-CN/${p}: ${p} is bilingual; keep one file`)
  }
}

function checkReadmes() {
  const pairs = [
    ['README.md', 'README.zh-CN.md'],
    ['README.zh-CN.md', 'README.md'],
  ]
  for (const [from, to] of pairs) {
    const file = join(root, from)
    if (!existsSync(file)) {
      problems.push(`${from}: missing`)
      continue
    }
    const linked = linksOf(file).some(({ target }) => target.split('#')[0] === to)
    if (!linked) problems.push(`${from}: does not link to ${to}`)
  }
}

const files = [
  ...ROOT_FILES.map((f) => join(root, f)).filter((f) => existsSync(f)),
  ...walk(join(root, 'docs'), []),
]
for (const f of REQUIRED) {
  if (!existsSync(join(root, f))) problems.push(`${f}: missing`)
}
for (const f of files) checkLinks(f)
checkTranslations()
checkReadmes()

if (problems.length > 0) {
  for (const p of problems) process.stderr.write(`${p}\n`)
  process.stderr.write(`check-docs: ${problems.length} problem(s)\n`)
  process.exit(1)
}
process.stdout.write(`check-docs: ${files.length} files OK\n`)
