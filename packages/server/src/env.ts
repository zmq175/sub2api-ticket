import { z } from 'zod'

const emptyToUndef = (v: unknown) => (v === '' ? undefined : v)

const schema = z
  .object({
    SUB2API_BASE_URL: z.url().transform((s) => s.replace(/\/+$/, '')),
    PUBLIC_URL: z.url(),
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
    LOG_LEVEL: z.preprocess(
      emptyToUndef,
      z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    ),
  })
  .superRefine((v, ctx) => {
    if (v.DB_DRIVER === 'postgres' && !v.DATABASE_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'required when DB_DRIVER=postgres',
      })
    }
  })

export type Env = z.infer<typeof schema>

export function parseEnv(raw: Record<string, string | undefined>): Env {
  const r = schema.safeParse(raw)
  if (r.success) return r.data
  const fields = [...new Set(r.error.issues.map((i) => String(i.path[0] ?? '(env)')))]
  throw new Error(`Invalid environment: ${fields.join(', ')}`)
}
