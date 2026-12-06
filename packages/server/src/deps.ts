import type { Db, Dialect } from './db/schema'
import type { Env } from './env'
import type { Logger } from './logging/logger'
import type { BlobStore } from './storage/types'

export interface MailCapabilities {
  smtpSecure: ('tls' | 'starttls' | 'none')[]
  cloudflare: boolean
  resend: true
}

export const NODE_MAIL_CAPABILITIES: MailCapabilities = {
  smtpSecure: ['tls', 'starttls', 'none'],
  cloudflare: false,
  resend: true,
}

export interface AppDeps {
  env: Env
  db: Db
  dialect: Dialect
  fetch: typeof fetch
  now: () => number
  logger: Logger
  storage: BlobStore
  mailCapabilities: MailCapabilities
}
