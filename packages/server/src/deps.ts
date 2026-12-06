import type { Db, Dialect } from './db/schema'
import type { Env } from './env'
import type { Logger } from './logging/logger'

export interface AppDeps {
  env: Env
  db: Db
  dialect: Dialect
  fetch: typeof fetch
  now: () => number
  logger: Logger
}
