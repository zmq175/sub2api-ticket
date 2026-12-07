import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { RESTORE_EXIT_CODES } from '@sub2api-ticket/shared'
import { afterAll, describe, expect, test } from 'vitest'
import { envSchema } from '../src/env'

// The documentation states facts the code owns: the environment variables, the restore exit
// codes, the anchor the admin page links to and the compatibility table. scripts/check-docs.mjs
// (also run by CI's meta job) checks links, anchors and the English / Chinese page pairs.

const root = join(import.meta.dirname, '..', '..', '..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')
const script = join(root, 'scripts', 'check-docs.mjs')
const checkDocs = (...args: string[]) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

const LANGS = [
  { lang: 'en', dir: 'docs', readme: 'README.md', unofficial: 'not an official sub2api project' },
  {
    lang: 'zh-CN',
    dir: 'docs/zh-CN',
    readme: 'README.zh-CN.md',
    unofficial: '非 sub2api 官方项目',
  },
] as const

/** `| 3 | `BACKUP_INCOMPATIBLE` / `BACKUP_CORRUPT` | … |` rows → { name: code }. */
function exitCodeTable(md: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [, code, names = ''] of md.matchAll(
    /^\|\s*(\d+)\s*\|\s*((?:`[A-Z_]+`[\s/,]*)+)\|/gm,
  )) {
    for (const [, name = ''] of names.matchAll(/`([A-Z_]+)`/g)) out[name] = Number(code)
  }
  return out
}

describe.each(LANGS)('$lang docs', ({ dir, readme, unofficial }) => {
  test('configuration.md lists every environment variable of envSchema', () => {
    const md = read(`${dir}/configuration.md`)
    const missing = Object.keys(envSchema.shape).filter((k) => !md.includes(`\`${k}\``))
    expect(missing).toEqual([])
  })

  test('backup-restore.md exit code table equals RESTORE_EXIT_CODES', () => {
    expect(exitCodeTable(read(`${dir}/backup-restore.md`))).toEqual(RESTORE_EXIT_CODES)
  })

  test('backup-restore.md has the explicit cloudflare-free-plan anchor', () => {
    expect(read(`${dir}/backup-restore.md`)).toContain('<a id="cloudflare-free-plan"></a>')
  })

  test('README says it is unofficial and carries the tested sub2api versions', () => {
    const md = read(readme)
    expect(md).toContain(unofficial)
    expect(md).toMatch(/^\|\s*v0\.2\.27\s*\|/m)
    expect(md).toMatch(/^\|\s*`Wei-Shaw\/sub2api@aa5d53fe`\s*\|/m)
  })

  test.each(['cloudflare', 'docker', 'node'])('deploy/%s.md says it is unofficial', (name) => {
    expect(read(`${dir}/deploy/${name}.md`)).toContain(unofficial)
  })
})

test('the English README says it is not affiliated with sub2api', () => {
  expect(read('README.md')).toContain('not affiliated')
})

describe('scripts/check-docs.mjs', () => {
  test('the repository docs pass', () => {
    const r = checkDocs()
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
  })

  const tmp = mkdtempSync(join(tmpdir(), 'check-docs-'))
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))
  const fixture = (name: string, files: Record<string, string>) => {
    const dir = join(tmp, name)
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), text)
    }
    return dir
  }
  const readmes = {
    'README.md': '# A\n\n[中文](README.zh-CN.md)\n',
    'README.zh-CN.md': '# A\n\n[English](README.md)\n',
    'SECURITY.md': '# Security\n',
    'CONTRIBUTING.md': '# Contributing\n',
  }

  test('accepts heading slugs (incl. Chinese and repeats), explicit ids and code spans', () => {
    const dir = fixture('ok', {
      ...readmes,
      'docs/a.md': [
        '# Title',
        '## P3 → P4 (agent workspace)',
        '### Same',
        '### Same',
        '<a id="free"></a>',
        '## Free',
        '[x](#p3--p4-agent-workspace) [y](#same-1) [z](b.md#free) [w](zh-CN/a.md#吊销邮件链接代替更换-app_secret)',
        '`[not a link](nowhere.md)`',
        '```',
        '[also not](nowhere.md)',
        '```',
        '[ext](https://example.com/x#y)',
      ].join('\n'),
      'docs/b.md': '<a id="free"></a>\n## Kostenlos\n',
      'docs/zh-CN/a.md': '## 吊销邮件链接（代替更换 `APP_SECRET`）\n',
      'docs/zh-CN/b.md': '# b\n',
      'docs/UPGRADING.md': '# Upgrading\n',
    })
    const r = checkDocs('--root', dir)
    expect(r.stderr).toBe('')
    expect(r.code).toBe(0)
  })

  test('reports broken links, missing anchors, missing translations and README pairs', () => {
    const dir = fixture('bad', {
      'README.md': '# A\n\n[gone](docs/gone.md) [anchor](docs/a.md#nope)\n',
      'README.zh-CN.md': '# A\n',
      'docs/a.md': '# A\n',
      'docs/zh-CN/a.md': '# A\n',
      'docs/only-en.md': '# B\n',
      'docs/zh-CN/only-zh.md': '# C\n',
      'docs/code.md': [
        'Write `<a id="shown"></a>` before the heading.',
        '[x](#shown) [bad](other%E0%A4%A.md) [bad anchor](#%E0%A4%A)',
      ].join('\n'),
      'docs/zh-CN/code.md': '# code\n',
    })
    const r = checkDocs('--root', dir)
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('README.md:3: link target not found: docs/gone.md')
    expect(r.stderr).toContain('anchor #nope not found in docs/a.md')
    expect(r.stderr).toContain('docs/only-en.md: no Chinese page docs/zh-CN/only-en.md')
    expect(r.stderr).toContain('docs/zh-CN/only-zh.md: no English page docs/only-zh.md')
    expect(r.stderr).toContain('README.md: does not link to README.zh-CN.md')
    expect(r.stderr).toContain('README.zh-CN.md: does not link to README.md')
    expect(r.stderr).toContain('SECURITY.md: missing')
    expect(r.stderr).toContain('CONTRIBUTING.md: missing')
    // An <a id> inside a code span is text, not an anchor.
    expect(r.stderr).toContain('docs/code.md:2: anchor #shown not found in docs/code.md')
    // Malformed percent-encoding is reported, not a crash.
    expect(r.stderr).toContain(
      'docs/code.md:2: malformed percent-encoding in link: other%E0%A4%A.md',
    )
    expect(r.stderr).toContain('docs/code.md:2: malformed percent-encoding in link: #%E0%A4%A')
  })
})
