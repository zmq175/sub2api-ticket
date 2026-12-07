// Node only. The `sub2api-ticket` command line (bin/sub2api-ticket runs the bundled dist/cli.js).
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { APP_VERSION } from '../version'
import { backupToFile } from './backup'
import { type CliEnvNeed, parseCliEnv, UsageError } from './env'
import { RestoreError, restoreArchive } from './restore'

export interface CliIo {
  env: Record<string, string | undefined>
  stdout(s: string): void
  stderr(s: string): void
}

export const HELP = `Usage:
  sub2api-ticket backup  --out <file> [--with-attachments] [--from-d1-export <dump.sql>]
  sub2api-ticket restore <file> [--force] [--drop-secrets] [--skip-attachments] [--check]
                                [--to-d1-sql <out.sql>] [--tmp-dir <dir>]
  sub2api-ticket --version | --help

Environment:
  APP_SECRET is always required. backup and restore (into a database) also need DB_DRIVER and
  SQLITE_PATH or DATABASE_URL. STORAGE_* is needed for attachments: restoring a backup that has
  attachments without STORAGE_DRIVER exits 1 unless --skip-attachments is given. restore --check
  and --to-d1-sql need no database. --tmp-dir is created if it does not exist.

Output: one JSON line on stdout; progress on stderr.
Exit codes: 0 ok, 1 usage or unexpected error, 2 target not empty, 3 backup incompatible or
damaged, 4 APP_SECRET differs (see --drop-secrets), 5 attachment storage failed.
`

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  out: { type: 'string' },
  'with-attachments': { type: 'boolean' },
  'from-d1-export': { type: 'string' },
  force: { type: 'boolean' },
  'drop-secrets': { type: 'boolean' },
  'skip-attachments': { type: 'boolean' },
  check: { type: 'boolean' },
  'to-d1-sql': { type: 'string' },
  'tmp-dir': { type: 'string' },
} as const

const ALLOWED: Record<string, readonly string[]> = {
  backup: ['out', 'with-attachments', 'from-d1-export'],
  restore: ['force', 'drop-secrets', 'skip-attachments', 'check', 'to-d1-sql', 'tmp-dir'],
}

const processIo = (): CliIo => ({
  env: process.env,
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
})

/** Runs one command; returns the exit code. Every command prints exactly one JSON line on stdout. */
export async function main(argv: string[], io: CliIo = processIo()): Promise<number> {
  const log = (m: string) => io.stderr(`${m}\n`)
  const fail = (code: string, message: string, exitCode: number) => {
    log(`error: ${message}`)
    io.stdout(`${JSON.stringify({ ok: false, error: { code, message } })}\n`)
    return exitCode
  }
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true })
  } catch (e) {
    io.stderr(HELP)
    return fail('USAGE', (e as Error).message, 1)
  }
  const { values: v, positionals } = parsed
  if (v.help) {
    io.stdout(HELP)
    return 0
  }
  if (v.version) {
    io.stdout(`${APP_VERSION}\n`)
    return 0
  }
  const [command, ...rest] = positionals
  try {
    if (!command || !(command in ALLOWED)) {
      io.stderr(HELP)
      throw new UsageError(command ? `unknown command: ${command}` : 'no command given')
    }
    const allowed = ALLOWED[command] as readonly string[]
    for (const k of Object.keys(v)) {
      if (!allowed.includes(k)) throw new UsageError(`--${k} is not an option of ${command}`)
    }

    if (command === 'backup') {
      if (rest.length > 0) throw new UsageError(`unexpected argument: ${rest[0]}`)
      if (!v.out) throw new UsageError('backup needs --out <file>')
      const includeAttachments = v['with-attachments'] === true
      const fromD1Export = v['from-d1-export']
      const env = parseCliEnv(io.env, {
        db: fromD1Export === undefined,
        storage: includeAttachments ? 'required' : 'none',
      })
      const summary = await backupToFile({
        env,
        out: v.out,
        includeAttachments,
        ...(fromD1Export !== undefined ? { fromD1Export } : {}),
        log,
      })
      io.stdout(`${JSON.stringify({ ok: true, file: v.out, ...summary })}\n`)
      return 0
    }

    // restore
    if (rest.length !== 1) throw new UsageError('restore needs exactly one archive file')
    const check = v.check === true
    const toD1Sql = v['to-d1-sql']
    if (check && toD1Sql !== undefined) throw new UsageError('use --check or --to-d1-sql, not both')
    const skipAttachments = v['skip-attachments'] === true
    const need: CliEnvNeed = {
      db: !check && toD1Sql === undefined,
      storage: check || skipAttachments ? 'none' : 'optional',
    }
    const report = await restoreArchive({
      file: rest[0] as string,
      env: parseCliEnv(io.env, need),
      force: v.force === true,
      dropSecrets: v['drop-secrets'] === true,
      skipAttachments,
      check,
      ...(toD1Sql !== undefined ? { toD1Sql } : {}),
      ...(v['tmp-dir'] !== undefined ? { tmpDir: v['tmp-dir'] } : {}),
      log,
    })
    io.stdout(`${JSON.stringify(report)}\n`)
    return 0
  } catch (e) {
    if (e instanceof RestoreError) return fail(e.code, e.message, e.exitCode)
    if (e instanceof UsageError) {
      return fail('USAGE', e.message, e.exitCode)
    }
    return fail('ERROR', e instanceof Error ? e.message : String(e), 1)
  }
}

function isEntry(): boolean {
  const script = process.argv[1]
  if (!script) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(script)).href
  } catch {
    return false
  }
}

if (isEntry()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      process.exitCode = 1
    },
  )
}
