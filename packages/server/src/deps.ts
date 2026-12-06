import type { Db, Dialect } from './db/schema'
import type { Env } from './env'
import type { Logger } from './logging/logger'
import type { SmtpConnect } from './mail/smtp'
import type { ClientIpSource } from './security/client-ip'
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

/** What the Cloudflare `send_email` binding accepts (builder form); Message-ID is set by the platform. */
export interface CloudflareEmailMessage {
  to: string
  from: string | { email: string; name: string }
  replyTo?: string
  subject: string
  html: string
  text: string
  /** Platform allowlist only: In-Reply-To, References, List-Unsubscribe, List-Unsubscribe-Post. */
  headers: Record<string, string>
}

/** Runtime-provided mail plumbing. A missing member means the transport is unavailable here. */
export interface MailDeps {
  /** Node: node:net/tls; Workers: cloudflare:sockets. */
  connect?: SmtpConnect
  /** Workers with a `send_email` binding named EMAIL. */
  cloudflareSend?: (msg: CloudflareEmailMessage) => Promise<{ messageId: string }>
  /** Overall deadline for one send (ms). Defaults to DEFAULT_SEND_DEADLINE_MS; tests shorten it. */
  deadlineMs?: number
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
  mail: MailDeps
  /** Fixed per runtime: Workers `cf-connecting-ip`; Node `socket`, or `x-forwarded-for` with TRUST_PROXY. */
  clientIpSource: ClientIpSource
}
