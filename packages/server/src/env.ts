import { z } from 'zod'

const httpUrl = z.url({ protocol: /^https?$/ })

const emptyToUndef = (v: unknown) => (v === '' ? undefined : v)

const schema = z.object({
  SUB2API_BASE_URL: httpUrl.transform((s) => s.replace(/\/+$/, '')),
  PUBLIC_URL: httpUrl,
  APP_SECRET: z.string().min(32),
  DB_DRIVER: z.enum(['sqlite', 'postgres', 'd1']),
  SQLITE_PATH: z.preprocess(emptyToUndef, z.string().default('./data/tickets.db')),
  DATABASE_URL: z.preprocess(emptyToUndef, z.string().optional()),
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
  LOG_LEVEL: z.preprocess(emptyToUndef, z.enum(['debug', 'info', 'warn', 'error']).default('info')),
})

export type Env = z.infer<typeof schema>

export function parseEnv(raw: Record<string, string | undefined>): Env {
  const r = schema.safeParse(raw)
  const fields = r.success
    ? []
    : [...new Set(r.error.issues.map((i) => String(i.path[0] ?? '(env)')))]
  // Checked on raw input so it is reported even when other fields fail.
  if (raw.DB_DRIVER === 'postgres' && !raw.DATABASE_URL && !fields.includes('DATABASE_URL')) {
    fields.push('DATABASE_URL')
  }
  if (r.success && fields.length === 0) return r.data
  throw new Error(`Invalid environment: ${fields.join(', ')}`)
}
