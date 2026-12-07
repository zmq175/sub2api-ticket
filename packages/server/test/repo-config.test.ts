import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { parse } from 'yaml'

// Repository-level release guarantees: GHCR is pushed only from tag builds of release.yml,
// cross-line CI steps are gated per step (never continue-on-error), Renovate groups and the
// image identity (compose image name = Dockerfile LABEL source).

const root = join(import.meta.dirname, '..', '..', '..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')

const IMAGE_REPO = 'ghcr.io/zmq175/sub2api-ticket'
const SOURCE_URL = 'https://github.com/zmq175/sub2api-ticket'

type Step = {
  id?: string
  name?: string
  if?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
}
type Job = { if?: string; needs?: string | string[]; permissions?: unknown; steps?: Step[] }
type Workflow = { on?: unknown; permissions?: unknown; jobs: Record<string, Job> }

const workflowDir = join(root, '.github', 'workflows')
const workflowFiles = readdirSync(workflowDir).filter((f) => /\.ya?ml$/.test(f))
const workflowText = (f: string) => readFileSync(join(workflowDir, f), 'utf8')
const workflow = (f: string) => parse(workflowText(f)) as Workflow
const steps = (wf: Workflow) => Object.values(wf.jobs).flatMap((j) => j.steps ?? [])
/** A step that would publish an image: push input, registry/push outputs, or a CLI --push. */
const pushes = (s: Step) =>
  s.with?.push === true ||
  s.with?.push === 'true' ||
  /push=true|type=registry/.test(String(s.with?.outputs ?? '')) ||
  /(^|\s)--push(\s|=|$)/m.test(s.run ?? '')

const ci = workflow('ci.yml')

describe('ci.yml', () => {
  test('token is read-only: top-level permissions are exactly contents: read', () => {
    expect(ci.permissions).toEqual({ contents: 'read' })
    for (const job of Object.values(ci.jobs)) expect(job.permissions).toBeUndefined()
  })

  test('never pushes or logs in to a registry', () => {
    for (const s of steps(ci)) {
      expect(pushes(s)).toBe(false)
      expect(s.uses ?? '').not.toMatch(/^docker\/login-action/)
      expect(s.run ?? '').not.toMatch(/docker\s+(push|login)/)
    }
  })

  test('has the docker, meta and roundtrip jobs', () => {
    expect(Object.keys(ci.jobs)).toEqual(expect.arrayContaining(['docker', 'meta', 'roundtrip']))
  })

  test('docker job: multi-arch build without push, then an amd64 image loaded for smoke tests', () => {
    const build = (ci.jobs.docker?.steps ?? []).filter((s) =>
      s.uses?.startsWith('docker/build-push-action@'),
    )
    expect(build.map((s) => s.with)).toEqual([
      expect.objectContaining({
        platforms: 'linux/amd64,linux/arm64',
        push: false,
        'cache-from': 'type=gha',
        'cache-to': 'type=gha,mode=max',
      }),
      expect.objectContaining({
        platforms: 'linux/amd64',
        load: true,
        push: false,
        tags: `${IMAGE_REPO}:ci`,
        'cache-from': 'type=gha',
      }),
    ])
  })

  test('docker job: bounded runtime (arm64 builds run under QEMU)', () => {
    expect((ci.jobs.docker as Job & { 'timeout-minutes'?: number })['timeout-minutes']).toBe(45)
  })

  test('docker job: image --version check is gated on the CLI wrapper existing', () => {
    const v = (ci.jobs.docker?.steps ?? []).find((s) => s.run?.includes('sub2api-ticket --version'))
    expect(v?.if).toBe("hashFiles('packages/server/bin/sub2api-ticket') != ''")
    expect(v?.run).toContain(`${IMAGE_REPO}:ci`)
  })

  test('roundtrip job: a gate step right after checkout, every later step conditioned on it', () => {
    const all = ci.jobs.roundtrip?.steps ?? []
    const rest = all.filter((s) => !s.uses?.startsWith('actions/checkout@'))
    expect(all[0]?.uses).toMatch(/^actions\/checkout@/)
    const [gate, ...gated] = rest
    expect(gate?.id).toBe('gate')
    expect(gate?.if).toBe("hashFiles('packages/server/test/roundtrip.test.ts') != ''")
    expect(gate?.run).toContain('run=true')
    expect(gate?.run).toContain('$GITHUB_OUTPUT')
    expect(gated.length).toBeGreaterThan(0)
    for (const s of gated) expect(s.if).toBe("steps.gate.outputs.run == 'true'")
    const runs = gated.map((s) => s.run ?? '').join('\n')
    expect(runs).toContain('pnpm --filter @sub2api-ticket/server build')
    expect(runs).toContain('vitest run test/roundtrip.test.ts')
    expect(runs).toContain('scripts/cloudflare/selftest-local.sh')
  })

  test('meta job: actionlint, shellcheck, renovate validator and the gated docs check', () => {
    const meta = ci.jobs.meta?.steps ?? []
    const runs = meta.map((s) => s.run ?? '').join('\n')
    expect(runs).toMatch(/rhysd\/actionlint:\d+\.\d+\.\d+/)
    expect(runs).toContain('xargs -0 -r shellcheck')
    expect(runs).toMatch(
      /renovate@\d+ -- renovate-config-validator --strict --no-global renovate\.json/,
    )
    const docs = meta.find((s) => s.run?.includes('scripts/check-docs.mjs'))
    expect(docs?.if).toBe("hashFiles('scripts/check-docs.mjs') != ''")
  })
})

describe('all workflows', () => {
  test.each(workflowFiles)(
    '%s pins every action to a full commit SHA with its version as a comment (Renovate keeps both)',
    (f) => {
      const uses = workflowText(f)
        .split('\n')
        .filter((l) => /^\s*(-\s+)?uses:/.test(l))
      expect(uses.length).toBeGreaterThan(0)
      for (const l of uses) {
        expect(l).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/)
      }
    },
  )

  test.each(workflowFiles)('%s never uses continue-on-error', (f) => {
    expect(workflowText(f)).not.toContain('continue-on-error')
  })

  test.each(workflowFiles)('%s has no job-level if using hashFiles (GitHub rejects it)', (f) => {
    for (const job of Object.values(workflow(f).jobs))
      expect(job.if ?? '').not.toContain('hashFiles')
  })

  test.each(workflowFiles.filter((f) => f !== 'release.yml'))(
    '%s: no pushing step and no packages: write outside release.yml',
    (f) => {
      for (const s of steps(workflow(f))) expect(pushes(s)).toBe(false)
      expect(workflowText(f)).not.toMatch(/packages:\s*write/)
    },
  )
})

const hasRelease = existsSync(join(workflowDir, 'release.yml'))

describe.skipIf(!hasRelease)('release.yml', () => {
  const release = () => workflow('release.yml')

  test("triggers only on push of tags ['v*']", () => {
    expect(release().on).toEqual({ push: { tags: ['v*'] } })
  })

  test('every pushing step (push: true, registry outputs, --push) is guarded by a tag-ref condition', () => {
    const pushing = steps(release()).filter(pushes)
    expect(pushing.length).toBeGreaterThan(0)
    for (const s of pushing) expect(s.if).toContain("startsWith(github.ref, 'refs/tags/v')")
  })

  test('docker/metadata-action uses the fixed flavor and semver tag rules', () => {
    const meta = steps(release()).filter((s) => s.uses?.startsWith('docker/metadata-action@'))
    expect(meta).toHaveLength(1)
    expect(meta[0]?.with?.flavor).toBe('latest=auto')
    const tags = String(meta[0]?.with?.tags)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    expect(tags).toEqual([
      'type=semver,pattern={{version}}',
      'type=semver,pattern={{major}}.{{minor}}',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, not JS
      "type=semver,pattern={{major}},enable=${{ !startsWith(github.ref, 'refs/tags/v0.') }}",
    ])
  })

  test('image job: the only packages: write; multi-arch push of the compose image repo', () => {
    const wf = release()
    expect(wf.permissions).toEqual({ contents: 'read' })
    const writers = Object.entries(wf.jobs).filter(([, j]) =>
      JSON.stringify(j.permissions ?? {}).includes('"packages":"write"'),
    )
    expect(writers.map(([name]) => name)).toEqual(['image'])
    const imageSteps = wf.jobs.image?.steps ?? []
    const meta = imageSteps.find((s) => s.uses?.startsWith('docker/metadata-action@'))
    expect(meta?.with?.images).toBe(IMAGE_REPO)
    const push = imageSteps.find((s) => s.uses?.startsWith('docker/build-push-action@'))
    expect(push?.with).toMatchObject({
      platforms: 'linux/amd64,linux/arm64',
      push: true,
      provenance: 'mode=max',
      sbom: true,
    })
    expect(String(push?.with?.['build-args'])).toMatch(/^VERSION=/)
  })

  test('job graph: verify gates everything; GHCR only after the bundle; release after both', () => {
    const jobs = release().jobs
    const needs = (name: string) => [jobs[name]?.needs ?? []].flat()
    expect(needs('workers-bundle')).toContain('verify')
    expect(needs('image')).toEqual(expect.arrayContaining(['verify', 'workers-bundle']))
    expect(needs('release')).toEqual(expect.arrayContaining(['image', 'workers-bundle']))
    expect(jobs.release?.permissions).toEqual({ contents: 'write' })
  })

  test('verify requires a dated CHANGELOG section for the tag', () => {
    const runs = (release().jobs.verify?.steps ?? []).map((s) => s.run ?? '')
    expect(runs.some((r) => /release-notes\.mjs --require-date /.test(r))).toBe(true)
  })
})

describe('Workers bundle', () => {
  test('ci.yml workers job builds the bundle, unpacks it and dry-runs it standalone', () => {
    const run = (ci.jobs.workers?.steps ?? []).find((s) =>
      s.run?.includes('scripts/build-workers-bundle.sh'),
    )?.run
    expect(run).toMatch(/tar -xzf/)
    expect(run).toMatch(/deploy --dry-run/)
  })

  test('ci.yml workers job installs and runs the bundled command line (ruling T11-2)', () => {
    const run = (ci.jobs.workers?.steps ?? []).find((s) =>
      s.run?.includes('scripts/build-workers-bundle.sh'),
    )?.run
    expect(run).toContain('npm install --omit=dev --prefix cli')
    expect(run).toMatch(/node cli\/dist\/cli\.js --version/)
  })

  test('release.yml checks that the bundle carries the scripts and the command line', () => {
    const run = (workflow('release.yml').jobs['workers-bundle']?.steps ?? []).find((s) =>
      s.run?.includes('scripts/build-workers-bundle.sh'),
    )?.run
    for (const f of ['scripts/cloudflare/restore.sh', 'cli/dist/cli.js', 'cli/package.json']) {
      expect(run).toContain(f)
    }
  })

  // The scripts laid out as in the unpacked bundle (scripts/cloudflare next to cli/), with a stub
  // command line that records its arguments and a stub wrangler that must not be reached.
  describe.each(['backup.sh', 'restore.sh'])('%s in the bundle layout', (script) => {
    const dir = mkdtempSync(join(tmpdir(), 'bundle-layout-'))
    afterAll(() => rmSync(dir, { recursive: true, force: true }))
    const bundle = join(dir, 'bundle')
    mkdirSync(join(bundle, 'scripts', 'cloudflare'), { recursive: true })
    copyFileSync(
      join(root, 'scripts', 'cloudflare', script),
      join(bundle, 'scripts', 'cloudflare', script),
    )
    mkdirSync(join(bundle, 'cli', 'dist'), { recursive: true })
    const calls = join(dir, 'calls')
    // Records its arguments, then fails like a damaged backup (exit 3) so the script stops there.
    writeFileSync(
      join(bundle, 'cli', 'dist', 'cli.js'),
      `require('node:fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n'); process.exit(3)\n`,
    )
    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dir, 'bin', 'wrangler'), '#!/bin/sh\nexit 99\n', { mode: 0o755 })
    const archive = join(dir, 'backup.tar.gz')
    writeFileSync(archive, '')
    const run = (env: Record<string, string> = {}) => {
      rmSync(calls, { force: true })
      const r = spawnSync('bash', [join(bundle, 'scripts', 'cloudflare', script), archive], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
          APP_SECRET: 'bundle-layout-secret-bundle-layout-secret',
          ...env,
        },
      })
      const recorded = existsSync(calls) ? readFileSync(calls, 'utf8') : ''
      return { code: r.status, stderr: r.stderr, calls: recorded }
    }

    test('without cli/node_modules: exit 1 and the npm install command, nothing run', () => {
      rmSync(join(bundle, 'cli', 'node_modules'), { recursive: true, force: true })
      const r = run()
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('npm install --omit=dev --prefix')
      expect(r.calls).toBe('')
    })

    test('runs cli/dist/cli.js once its packages are installed', () => {
      mkdirSync(join(bundle, 'cli', 'node_modules'), { recursive: true })
      const r = run()
      // restore.sh starts with `restore --check`; backup.sh only reaches the command line after
      // the export, which the stub wrangler fails (exit 99) before.
      if (script === 'restore.sh') {
        expect(r.code).toBe(3)
        expect(r.calls).toBe(`restore ${archive} --check\n`)
      } else {
        expect(r.code).toBe(99)
        expect(r.calls).toBe('')
      }
    })

    test('SUB2API_TICKET_CLI overrides the bundled command line', () => {
      mkdirSync(join(bundle, 'cli', 'node_modules'), { recursive: true })
      const r = run({ SUB2API_TICKET_CLI: 'false' })
      expect(r.calls).toBe('')
      expect(r.code).toBe(script === 'restore.sh' ? 1 : 99)
    })
  })

  test('ci.yml workers job dry-runs the root (Deploy button) config from the repository root', () => {
    const runs = (ci.jobs.workers?.steps ?? []).map((s) => s.run ?? '')
    expect(runs).toContain('pnpm exec wrangler deploy --dry-run --outdir "$RUNNER_TEMP/root-build"')
  })
})

describe('renovate.json', () => {
  type Rule = {
    matchPackageNames?: string[]
    matchDatasources?: string[]
    groupName?: string
    allowedVersions?: string
  }
  type Renovate = {
    extends: string[]
    minimumReleaseAge: string
    packageRules: Rule[]
    lockFileMaintenance: { enabled: boolean }
  }
  let cached: Renovate | undefined
  const config = () => {
    cached ??= JSON.parse(read('renovate.json')) as Renovate
    return cached
  }
  const ruleIndex = (pred: (r: Rule) => boolean) => config().packageRules.findIndex(pred)
  const names = (r: Rule) => r.matchPackageNames ?? []

  test('extends recommended presets and pins action digests', () => {
    expect(config().extends).toEqual(
      expect.arrayContaining(['config:recommended', 'helpers:pinGitHubActionDigests']),
    )
  })

  test('waits 3 days before proposing a release and maintains the lockfile', () => {
    expect(config().minimumReleaseAge).toBe('3 days')
    expect(config().lockFileMaintenance.enabled).toBe(true)
  })

  test('wrangler + @cloudflare/** grouped; the later vitest group wins for the vitest plugin', () => {
    const cf = ruleIndex(
      (r) => names(r).includes('wrangler') && names(r).includes('@cloudflare/**'),
    )
    const vt = ruleIndex(
      (r) =>
        names(r).includes('vitest') &&
        names(r).includes('@vitest/**') &&
        names(r).includes('@cloudflare/vitest-plugin'),
    )
    expect(cf).toBeGreaterThanOrEqual(0)
    expect(vt).toBeGreaterThan(cf)
    expect(config().packageRules[cf]?.groupName).toBeTruthy()
    expect(config().packageRules[vt]?.groupName).toBeTruthy()
    expect(config().packageRules[vt]?.groupName).not.toBe(config().packageRules[cf]?.groupName)
  })

  test('custom managers track the actionlint image and renovate CLI pins in ci.yml', () => {
    const managers = (
      config() as Renovate & {
        customManagers?: { matchStrings: string[]; datasourceTemplate: string }[]
      }
    ).customManagers
    const ciText = workflowText('ci.yml')
    const found = (managers ?? []).flatMap((m) =>
      m.matchStrings.flatMap((re) =>
        [...ciText.matchAll(new RegExp(re, 'g'))].map(
          (x) => `${m.datasourceTemplate}:${x.groups?.depName}@${x.groups?.currentValue}`,
        ),
      ),
    )
    expect(found).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^docker:rhysd\/actionlint@\d+\.\d+\.\d+$/),
        expect.stringMatching(/^npm:renovate@\d+$/),
      ]),
    )
  })

  test('docker node image stays on Node 24 (< 25)', () => {
    const node = config().packageRules.find(
      (r) => r.matchDatasources?.includes('docker') && names(r).includes('node'),
    )
    expect(node?.allowedVersions).toBe('<25')
  })
})

describe('image identity', () => {
  const dockerfile = read('Dockerfile')

  test('runtime stage starts with ARG VERSION=dev and the OCI labels', () => {
    const lines = dockerfile.split('\n')
    const from = lines.findIndex((l) => /^FROM node:24-slim AS runtime\s*$/.test(l))
    expect(from).toBeGreaterThanOrEqual(0)
    expect(lines[from + 1]).toBe('ARG VERSION=dev')
    expect(lines[from + 2]).toMatch(/^LABEL /)
    const label = (key: string) =>
      dockerfile.match(new RegExp(`org\\.opencontainers\\.image\\.${key}="?([^"\\s]+)`))?.[1]
    expect(label('source')).toBe(SOURCE_URL)
    expect(label('version')).toBe('$VERSION')
    expect(label('licenses')).toBe('MIT')
    expect(label('title')).toBe('sub2api-ticket')
    expect(dockerfile).toMatch(/org\.opencontainers\.image\.description="[^"]+"/)
  })

  test.each(['docker-compose.yml', 'docker-compose.postgres.yml'])(
    '%s runs the GHCR image of the LABEL source repo and can still build',
    (f) => {
      const app = (parse(read(f)) as { services: { app: { image: string; build: string } } })
        .services.app
      expect(app.image).toBe(`${IMAGE_REPO}:\${TICKET_VERSION:-latest}`)
      expect(app.build).toBe('.')
      // Same repository on both sides: ghcr.io/<owner>/<name> <-> https://github.com/<owner>/<name>
      expect(app.image.split(':')[0]?.replace(/^ghcr\.io\//, 'https://github.com/')).toBe(
        SOURCE_URL,
      )
    },
  )
})
