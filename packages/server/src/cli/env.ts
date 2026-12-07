// Node only. Environment of the command line: only the variables the subcommand needs (the server's
// parseEnv also demands SUB2API_BASE_URL and others that backup and restore never use).
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { z } from 'zod'
import { createPostgresDb, createSqliteDb } from '../db/dialects'
import type { Db } from '../db/schema'
import { envSchema } from '../env'
import { createLocalStore } from '../storage/local'
import { createS3Store } from '../storage/s3'
import type { BlobStore } from '../storage/types'

/** Wrong arguments or environment: exit code 1, with a message naming what is wrong. */
export class UsageError extends Error {
  readonly exitCode = 1
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

export interface CliEnv {
  /** Always required: backups compute `secretCheck` with it, restores compare against it. */
  APP_SECRET: string
  /** Set when the subcommand reads or writes a database. */
  DB_DRIVER?: 'sqlite' | 'postgres'
  SQLITE_PATH?: string
  DATABASE_URL?: string
  /** Unset: no attachment store (restoring a backup with attachments then needs --skip-attachments). */
  STORAGE_DRIVER?: 'local' | 's3'
  STORAGE_DIR?: string
  S3_ENDPOINT?: string
  S3_BUCKET?: string
  S3_ACCESS_KEY_ID?: string
  S3_SECRET_ACCESS_KEY?: string
  S3_REGION?: string
  S3_FORCE_PATH_STYLE?: boolean
}

export interface CliEnvNeed {
  /** The subcommand opens DB_DRIVER's database. */
  db: boolean
  /** `required`: STORAGE_DRIVER must be set; `optional`: parsed when set; `none`: ignored. */
  storage: 'required' | 'optional' | 'none'
}

const HINTS: Record<string, string> = {
  APP_SECRET: 'APP_SECRET (at least 32 characters: the secret the server runs with)',
  DB_DRIVER: 'DB_DRIVER (sqlite or postgres)',
  DATABASE_URL: 'DATABASE_URL (required with DB_DRIVER=postgres)',
  SQLITE_PATH: 'SQLITE_PATH (required with DB_DRIVER=sqlite)',
  STORAGE_DRIVER: 'STORAGE_DRIVER (local or s3; for Cloudflare R2 use s3 with its S3 endpoint)',
}
const S3_REQUIRED = [
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const

/**
 * Validates only what `need` asks for, field by field with the server's `envSchema` rules.
 * Throws a UsageError listing every missing or invalid variable.
 */
export function parseCliEnv(raw: Record<string, string | undefined>, need: CliEnvNeed): CliEnv {
  const bad: string[] = []
  const add = (k: string) => {
    if (!bad.includes(k)) bad.push(k)
  }
  type Key = keyof typeof envSchema.shape
  const pick = <K extends Key>(keys: readonly K[]) => {
    const mask: Partial<Record<Key, true>> = {}
    for (const k of keys) mask[k] = true
    const r = envSchema.pick(mask).safeParse(raw)
    if (!r.success) for (const i of r.error.issues) add(String(i.path[0] ?? '(env)'))
    return r.success ? (r.data as Pick<z.infer<typeof envSchema>, K>) : null
  }

  const out: CliEnv = { APP_SECRET: '' }
  const secret = pick(['APP_SECRET'])
  if (secret) out.APP_SECRET = secret.APP_SECRET

  if (need.db) {
    const db = pick(['DB_DRIVER', 'SQLITE_PATH', 'DATABASE_URL'])
    // d1 is a Workers binding: the command line reads a D1 database through --from-d1-export.
    if (raw.DB_DRIVER === 'd1') add('DB_DRIVER')
    if (raw.DB_DRIVER === 'postgres' && !raw.DATABASE_URL) add('DATABASE_URL')
    // No silent default: restoring into (or backing up) the wrong file is worse than an error.
    if (raw.DB_DRIVER === 'sqlite' && !raw.SQLITE_PATH) add('SQLITE_PATH')
    if (db && db.DB_DRIVER !== 'd1') {
      out.DB_DRIVER = db.DB_DRIVER
      if (db.DB_DRIVER === 'sqlite') out.SQLITE_PATH = db.SQLITE_PATH
      else out.DATABASE_URL = db.DATABASE_URL
    }
  }

  const storageSet = raw.STORAGE_DRIVER !== undefined && raw.STORAGE_DRIVER !== ''
  if (need.storage === 'required' && !storageSet) add('STORAGE_DRIVER')
  if (need.storage !== 'none' && storageSet) {
    const st = pick([
      'STORAGE_DRIVER',
      'STORAGE_DIR',
      'S3_ENDPOINT',
      'S3_BUCKET',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      'S3_REGION',
      'S3_FORCE_PATH_STYLE',
    ])
    if (raw.STORAGE_DRIVER === 'r2') add('STORAGE_DRIVER')
    if (raw.STORAGE_DRIVER === 's3') for (const k of S3_REQUIRED) if (!raw[k]) add(k)
    if (st && st.STORAGE_DRIVER !== 'r2') Object.assign(out, st)
  }

  if (bad.length > 0) {
    throw new UsageError(
      `Missing or invalid environment variables: ${bad.map((k) => HINTS[k] ?? k).join(', ')}`,
    )
  }
  return out
}

/** Opens DB_DRIVER's database (creating a SQLite file's directory). */
export function openCliDb(env: CliEnv): { db: Db; dialect: 'sqlite' | 'postgres' } {
  if (env.DB_DRIVER === 'sqlite' && env.SQLITE_PATH) {
    const file = env.SQLITE_PATH
    if (file !== ':memory:' && !file.startsWith('file:')) {
      mkdirSync(dirname(resolve(file)), { recursive: true })
    }
    return { db: createSqliteDb(file), dialect: 'sqlite' }
  }
  if (env.DB_DRIVER === 'postgres' && env.DATABASE_URL) {
    return { db: createPostgresDb(env.DATABASE_URL), dialect: 'postgres' }
  }
  throw new UsageError(`Missing or invalid environment variables: ${HINTS.DB_DRIVER}`)
}

/** The attachment store of STORAGE_*, or null when STORAGE_DRIVER is unset. */
export function openCliStorage(env: CliEnv): BlobStore | null {
  if (env.STORAGE_DRIVER === 'local') {
    return createLocalStore(resolve(env.STORAGE_DIR ?? './data/attachments'))
  }
  if (env.STORAGE_DRIVER === 's3') {
    // parseCliEnv guarantees the S3_* fields for s3.
    return createS3Store({
      endpoint: env.S3_ENDPOINT as string,
      bucket: env.S3_BUCKET as string,
      region: env.S3_REGION ?? 'auto',
      accessKeyId: env.S3_ACCESS_KEY_ID as string,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY as string,
      forcePathStyle: env.S3_FORCE_PATH_STYLE ?? true,
    })
  }
  return null
}
