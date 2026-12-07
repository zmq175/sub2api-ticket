import { z } from 'zod'

const httpUrl = z.url({ protocol: /^https?$/ })

/** `true`/`false`/`1`/`0`, any letter case (`TRUE`, `True`); empty means the default. */
const boolFlag = (dflt: 'true' | 'false') =>
  z.preprocess(
    (v) => (v === '' ? undefined : typeof v === 'string' ? v.toLowerCase() : v),
    z
      .enum(['true', 'false', '1', '0'])
      .default(dflt)
      .transform((v) => v === 'true' || v === '1'),
  )

const emptyToUndef = (v: unknown) => (v === '' ? undefined : v)

/** Field-by-field rules; `parseEnv` adds the cross-field checks. The CLI reuses single fields. */
export const envSchema = z.object({
  SUB2API_BASE_URL: httpUrl.transform((s) => s.replace(/\/+$/, '')),
  PUBLIC_URL: httpUrl,
  APP_SECRET: z.string().min(32),
  DB_DRIVER: z.enum(['sqlite', 'postgres', 'd1']),
  SQLITE_PATH: z.preprocess(emptyToUndef, z.string().default('./data/tickets.db')),
  DATABASE_URL: z.preprocess(emptyToUndef, z.string().optional()),
  STORAGE_DRIVER: z.preprocess(emptyToUndef, z.enum(['local', 's3', 'r2']).default('local')),
  STORAGE_DIR: z.preprocess(emptyToUndef, z.string().default('./data/attachments')),
  S3_ENDPOINT: z.preprocess(emptyToUndef, httpUrl.optional()),
  S3_BUCKET: z.preprocess(emptyToUndef, z.string().optional()),
  S3_ACCESS_KEY_ID: z.preprocess(emptyToUndef, z.string().optional()),
  S3_SECRET_ACCESS_KEY: z.preprocess(emptyToUndef, z.string().optional()),
  S3_REGION: z.preprocess(emptyToUndef, z.string().default('auto')),
  S3_FORCE_PATH_STYLE: boolFlag('true'),
  PORT: z.preprocess(emptyToUndef, z.coerce.number().int().min(1).max(65535).default(8080)),
  BOOTSTRAP_ADMIN_EMAILS: z
    .string()
    .default('')
    .transform((s) =>
      s
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  /** Node only: behind a reverse proxy, key per-IP limits on the rightmost X-Forwarded-For hop. */
  TRUST_PROXY: boolFlag('false'),
  LOG_LEVEL: z.preprocess(emptyToUndef, z.enum(['debug', 'info', 'warn', 'error']).default('info')),
  /**
   * Workers only: the account's plan. `free` (default) keeps every invocation inside the Free
   * limits (10 ms CPU, 50 D1 queries): a backup advances one small step per 5-minute cron.
   * `paid` lets one invocation run a backup through (within 20 s and BACKUP_D1_PAID_MAX_STEPS)
   * and starts a backup created or deleted by an admin right away.
   */
  WORKERS_PLAN: z.preprocess(emptyToUndef, z.enum(['free', 'paid']).default('free')),
  /**
   * Node only: scheduler tick. At the default (60000) jobs run on wall-clock minutes; any other
   * value counts ticks as minutes (tests and advanced tuning). Workers use the cron trigger.
   */
  SCHEDULER_INTERVAL_MS: z.preprocess(
    emptyToUndef,
    z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
  ),
})

const S3_REQUIRED = [
  'S3_ENDPOINT',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const

export type Env = z.infer<typeof envSchema>

export function parseEnv(raw: Record<string, string | undefined>): Env {
  const r = envSchema.safeParse(raw)
  const fields = r.success
    ? []
    : [...new Set(r.error.issues.map((i) => String(i.path[0] ?? '(env)')))]
  // Checked on raw input so it is reported even when other fields fail.
  if (raw.DB_DRIVER === 'postgres' && !raw.DATABASE_URL && !fields.includes('DATABASE_URL')) {
    fields.push('DATABASE_URL')
  }
  if (raw.STORAGE_DRIVER === 's3') {
    for (const k of S3_REQUIRED) if (!raw[k] && !fields.includes(k)) fields.push(k)
  }
  if (r.success && fields.length === 0) return r.data
  throw new Error(`Invalid environment: ${fields.join(', ')}`)
}
