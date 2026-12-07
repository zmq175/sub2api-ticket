// Mail transports: SMTP (Node and Workers sockets), Resend (HTTP API) and Cloudflare Email
// (`send_email` binding). Workers-safe: no node:* imports. Error messages never contain the SMTP
// password or the Resend API key.
import type { AppDeps, CloudflareEmailMessage } from '../deps'
import type { ResolvedEmailConfig } from '../domain/email-settings'
import { buildMime, deadlineText, MailError, type MailMessage, validateMessage } from './message'
import { smtpSend } from './smtp'

export interface MailTransport {
  /** Throws MailError (`kind`: config pauses delivery, permanent fails the row, transient retries). */
  send(msg: MailMessage): Promise<{ providerMessageId: string | null }>
}

/** The stored provider (or SMTP encryption) cannot be used on this runtime, e.g. a config saved
 *  on Workers read on Node. A configuration error: delivery pauses until the settings change. */
export class TransportUnavailableError extends MailError {
  constructor() {
    super('transport not available in this runtime', true, { config: true })
    this.name = 'TransportUnavailableError'
  }
}

/** Overall budget for one send, below the ~100 s at which the Cloudflare edge gives up on a
 *  request, so a synchronous test send always answers and nothing outlives the request. */
export const DEFAULT_SEND_DEADLINE_MS = 45_000

export interface TransportOptions {
  /** Overall deadline for one `send()`; default `deps.mail.deadlineMs` or 45 s. */
  deadlineMs?: number
}

const RESEND_URL = 'https://api.resend.com/emails'
const MAX_REASON = 300

/** Single-line, secret-free, bounded text for an error message. Redacts before truncating so a
 *  secret can never survive half-cut. */
function cleanReason(s: string, secrets: (string | null | undefined)[] = []): string {
  let out = s
  for (const sec of secrets) if (sec) out = out.split(sec).join('***')
  // C0/C1 controls and DEL (line breaks included) become a single space.
  out = out.replace(/[^\x20-\x7e\u00a0-\uffff]+/g, ' ').trim()
  return out.length > MAX_REASON ? `${out.slice(0, MAX_REASON)}…` : out
}

const errorText = (e: unknown): string =>
  e instanceof Error ? e.message : typeof e === 'string' ? e : 'unknown error'

/** `Name <addr>`; the name is quoted when it has anything beyond atext, spaces and dots. */
export function resendFrom(name: string, address: string): string {
  const n = name.trim()
  if (!n) return address
  if (/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~. ]+$/.test(n)) return `${n} <${address}>`
  return `"${n.replace(/[\\"]/g, '\\$&')}" <${address}>`
}

function resendTransport(deps: AppDeps, apiKey: string, deadlineMs: number): MailTransport {
  return {
    async send(msg) {
      const { messageId, headers } = validateMessage(msg)
      const body = {
        from: resendFrom(msg.from.name, msg.from.address),
        to: [msg.to],
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
        headers: { 'Message-ID': messageId, ...Object.fromEntries(headers) },
      }
      // The deadline aborts the request and the body reads below.
      const signal = AbortSignal.timeout(deadlineMs)
      let res: Response
      try {
        res = await deps.fetch(RESEND_URL, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        })
      } catch (e) {
        if (signal.aborted) throw new MailError(deadlineText(deadlineMs), false)
        // No response at all (DNS, refused, TLS): host-level, so delivery pauses (R15).
        throw new MailError(
          `resend request failed: ${cleanReason(errorText(e), [apiKey])}`,
          false,
          {
            config: true,
          },
        )
      }
      if (res.ok) {
        const data = (await res.json().catch(() => null)) as { id?: unknown } | null
        return { providerMessageId: typeof data?.id === 'string' ? data.id : null }
      }
      // Resend errors are `{ statusCode, name, message }`; only `message` is shown.
      const data = (await res.json().catch(() => null)) as { message?: unknown } | null
      const reason =
        typeof data?.message === 'string' ? `: ${cleanReason(data.message, [apiKey])}` : ''
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 429
      // 401/403: the API key is wrong or lacks permission, so every message would fail alike.
      const config = res.status === 401 || res.status === 403
      throw new MailError(`resend rejected the message (${res.status}${reason})`, permanent, {
        config,
      })
    },
  }
}

// Documented Cloudflare Email error codes that retrying this message cannot fix (the message, its
// sender or its recipient is refused). Everything else (rate limits, internal errors, setup in
// progress, network failures, unknown shapes, and any code not listed here, including codes
// Cloudflare adds later) is transient.
const CLOUDFLARE_PERMANENT = new Set([
  'E_VALIDATION_ERROR',
  'E_FIELD_MISSING',
  'E_TOO_MANY_RECIPIENTS',
  'E_TOO_MANY_ATTACHMENTS',
  'E_CONTENT_TOO_LARGE',
  'E_SENDER_NOT_VERIFIED',
  'E_RECIPIENT_NOT_ALLOWED',
  'E_RECIPIENT_PLAN_RESTRICTED',
  'E_RECIPIENT_SUPPRESSED',
  'E_HEADER_NOT_ALLOWED',
  'E_HEADER_USE_API_FIELD',
  'E_HEADER_VALUE_INVALID',
  'E_HEADER_VALUE_TOO_LONG',
  'E_HEADER_NAME_INVALID',
  'E_HEADERS_TOO_LARGE',
  'E_HEADERS_TOO_MANY',
])

function cloudflareTransport(
  send: (m: CloudflareEmailMessage) => Promise<{ messageId: string }>,
  deadlineMs: number,
): MailTransport {
  return {
    async send(msg) {
      const { headers } = validateMessage(msg)
      const name = msg.from.name.trim()
      const m: CloudflareEmailMessage = {
        to: msg.to,
        from: name ? { email: msg.from.address, name } : msg.from.address,
        ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        // Message-ID is generated by the platform and is not on its header allowlist.
        headers: Object.fromEntries(headers),
      }
      // The binding call cannot be cancelled; the race only stops us waiting for it.
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new MailError(deadlineText(deadlineMs), false)), deadlineMs)
      })
      try {
        const sending = send(m)
        sending.catch(() => {})
        const r = await Promise.race([sending, timedOut])
        return { providerMessageId: typeof r?.messageId === 'string' ? r.messageId : null }
      } catch (e) {
        if (e instanceof MailError) throw e
        const code = (e as { code?: unknown } | null)?.code
        const c = typeof code === 'string' ? cleanReason(code) : ''
        throw new MailError(
          `cloudflare email failed${c ? ` (${c})` : ''}: ${cleanReason(errorText(e))}`,
          CLOUDFLARE_PERMANENT.has(c),
        )
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/**
 * Builds the transport for the stored config. Throws TransportUnavailableError when this runtime
 * cannot use it (cloudflare without a binding, SMTP encryption not offered here, no socket).
 */
export function createTransport(
  deps: AppDeps,
  cfg: ResolvedEmailConfig,
  opts: TransportOptions = {},
): MailTransport {
  const deadlineMs = opts.deadlineMs ?? deps.mail.deadlineMs ?? DEFAULT_SEND_DEADLINE_MS
  if (cfg.provider === 'resend') {
    if (!cfg.resendApiKey) {
      throw new MailError('Resend API key is not configured', true, { config: true })
    }
    return resendTransport(deps, cfg.resendApiKey, deadlineMs)
  }
  if (cfg.provider === 'cloudflare') {
    const send = deps.mail.cloudflareSend
    if (!send) throw new TransportUnavailableError()
    return cloudflareTransport(send, deadlineMs)
  }
  const smtp = cfg.smtp
  if (!smtp) throw new MailError('SMTP settings are not configured', true, { config: true })
  const connect = deps.mail.connect
  if (!connect || !deps.mailCapabilities.smtpSecure.includes(smtp.secure)) {
    throw new TransportUnavailableError()
  }
  const heloName = new URL(deps.env.PUBLIC_URL).hostname
  return {
    async send(msg) {
      const raw = buildMime(msg, new Date(deps.now()))
      await smtpSend(
        connect,
        {
          host: smtp.host,
          port: smtp.port,
          secure: smtp.secure,
          username: smtp.username,
          password: smtp.password ?? '',
          heloName,
        },
        { from: msg.from.address, to: msg.to },
        raw,
        { deadlineMs },
      )
      return { providerMessageId: null }
    },
  }
}
