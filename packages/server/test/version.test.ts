import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { APP_VERSION } from '../src/version'

// One version everywhere: every package.json, APP_VERSION and the newest CHANGELOG section.
// scripts/release-notes.mjs is what release.yml uses to gate a tag and to write the release notes.

const root = join(import.meta.dirname, '..', '..', '..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')
const script = join(root, 'scripts', 'release-notes.mjs')

const notes = (...args: string[]) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

describe('version', () => {
  test.each([
    'package.json',
    'packages/shared/package.json',
    'packages/server/package.json',
    'packages/web/package.json',
    'e2e/package.json',
  ])('%s version equals APP_VERSION', (f) => {
    expect((JSON.parse(read(f)) as { version: string }).version).toBe(APP_VERSION)
  })

  test('APP_VERSION is a release semver (X.Y.Z or X.Y.Z-rc.N)', () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+(-rc\.\d+)?$/)
  })
})

describe('CHANGELOG.md', () => {
  const changelog = () => read('CHANGELOG.md')
  const headings = () =>
    changelog()
      .split('\n')
      .filter((l) => l.startsWith('## '))

  test('has an [Unreleased] section first', () => {
    expect(headings()[0]).toBe('## [Unreleased]')
  })

  test('the newest version section is APP_VERSION, dated or still Unreleased', () => {
    const latest = headings().find((h) => /^## \[\d/.test(h))
    const v = APP_VERSION.replaceAll('.', '\\.')
    expect(latest).toMatch(new RegExp(`^## \\[${v}\\] - (\\d{4}-\\d{2}-\\d{2}|Unreleased)$`))
  })

  test('links the Unreleased comparison and the version', () => {
    expect(changelog()).toMatch(
      /^\[Unreleased\]: https:\/\/github\.com\/zmq175\/sub2api-ticket\/compare\/v\S+\.\.\.HEAD$/m,
    )
    expect(changelog()).toMatch(
      new RegExp(`^\\[${APP_VERSION.replaceAll('.', '\\.')}\\]: https://github\\.com/`, 'm'),
    )
  })
})

describe('scripts/release-notes.mjs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-notes-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const fixture = (name: string, text: string) => {
    const p = join(dir, name)
    writeFileSync(p, text)
    return p
  }
  const body = '### Added\n\n- First feature.\n- Second feature.'
  const dated = fixture(
    'dated.md',
    [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [1.2.0] - 2027-01-15',
      '',
      body,
      '',
      '## [1.1.0] - 2026-12-20',
      '',
      '- Older.',
      '',
      '[Unreleased]: https://github.com/zmq175/sub2api-ticket/compare/v1.2.0...HEAD',
      '[1.2.0]: https://github.com/zmq175/sub2api-ticket/compare/v1.1.0...v1.2.0',
      '',
    ].join('\n'),
  )
  const last = fixture(
    'last.md',
    [
      '## [Unreleased]',
      '',
      '## [1.0.0-rc.1] - 2027-02-01',
      '',
      '- Candidate.',
      '',
      '[1.0.0-rc.1]: https://github.com/zmq175/sub2api-ticket/releases/tag/v1.0.0-rc.1',
    ].join('\n'),
  )
  const unreleased = fixture(
    'unreleased.md',
    ['## [Unreleased]', '', '## [1.2.0] - Unreleased', '', body, ''].join('\n'),
  )

  test('prints the section body without its heading', () => {
    const r = notes('--file', dated, '1.2.0')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(`${body}\n`)
  })

  test('stops before the link reference definitions at the end of the file', () => {
    const r = notes('--file', last, '1.0.0-rc.1')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('- Candidate.\n')
  })

  test('without --require-date an Unreleased section is printed', () => {
    const r = notes('--file', unreleased, '1.2.0')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(`${body}\n`)
  })

  test('--require-date prints a dated section', () => {
    const r = notes('--require-date', '--file', dated, '1.2.0')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe(`${body}\n`)
  })

  test('--require-date fails on an Unreleased heading and says to set the date before tagging', () => {
    const r = notes('--require-date', '--file', unreleased, '1.2.0')
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('## [1.2.0] - Unreleased')
    expect(r.stderr).toContain('no valid release date')
    expect(r.stderr).toContain('"## [1.2.0] - YYYY-MM-DD"')
    expect(r.stderr).toContain('before tagging v1.2.0')
  })

  test.each([
    ['no date at all', '## [1.2.0]'],
    ['an impossible date', '## [1.2.0] - 2027-02-30'],
    ['a malformed date', '## [1.2.0] - 2027-1-5'],
  ])('--require-date fails on %s with the same generic message', (_, heading) => {
    const f = fixture(`bad-${heading.replace(/\W/g, '_')}.md`, `${heading}\n\n${body}\n`)
    const r = notes('--require-date', '--file', f, '1.2.0')
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain(`"${heading}" has no valid release date`)
    expect(r.stderr).toContain('"## [1.2.0] - YYYY-MM-DD"')
  })

  test('a version without a section fails with exit code 1', () => {
    const r = notes('--file', dated, '9.9.9')
    expect(r.code).toBe(1)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('no "## [9.9.9]" section')
  })

  test('a version is matched exactly (1.2.0 does not match 1.2.0-rc.1 or 11.2.0)', () => {
    const f = fixture(
      'exact.md',
      '## [1.2.0-rc.1] - 2027-01-01\n\n- rc\n\n## [11.2.0] - 2027-01-02\n\n- x\n',
    )
    expect(notes('--file', f, '1.2.0').code).toBe(1)
  })

  test('usage errors exit 2', () => {
    expect(notes().code).toBe(2)
    expect(notes('--file', dated, 'v1.2.0').code).toBe(2)
    expect(notes('--bogus', '1.2.0').code).toBe(2)
  })

  test(`the repository CHANGELOG has notes for ${APP_VERSION}`, () => {
    const r = notes(APP_VERSION)
    expect(r.code).toBe(0)
    expect(r.stdout).not.toMatch(/^## /m)
    expect(r.stdout).toContain('### Added')
  })

  test(`--require-date on the repository CHANGELOG matches its ${APP_VERSION} heading`, () => {
    const r = notes('--require-date', APP_VERSION)
    const isDated = /^## \[[^\]]+\] - \d{4}-\d{2}-\d{2}$/m.test(
      read('CHANGELOG.md')
        .split('\n')
        .find((l) => l.startsWith(`## [${APP_VERSION}]`)) ?? '',
    )
    // P5 ships "## [0.1.0] - Unreleased": a tag build fails until the owner sets the date (P6).
    expect(r.code).toBe(isDated ? 0 : 1)
  })
})
