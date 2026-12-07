export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface Logger {
  debug(msg: string, data?: unknown): void
  info(msg: string, data?: unknown): void
  warn(msg: string, data?: unknown): void
  error(msg: string, data?: unknown): void
}

const REDACTED = '[REDACTED]'
const SENSITIVE_KEY =
  /token|authorization|password|passwd|secret|api[-_]?key|cookie|credential|jwt|session/i
const URL_PARAM =
  /([?&#](?:[\w.-]*(?:token|secret|password|api[-_]?key|key|code|sig|signature)[\w.-]*)=)[^&#\s"']*/gi
const BEARER = /\b(Bearer)\s+[A-Za-z0-9\-._~+/=]+/gi
// Basic credentials are base64: at least 8 chars with a digit, capital, '+', '/' or '=' (so "Basic setup" survives).
const BASIC = /\b(Basic)\s+(?=[A-Za-z0-9+/]*[0-9A-Z+/=])[A-Za-z0-9+/]{8,}={0,2}/g
const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g

function redactString(s: string): string {
  return s
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(BASIC, `$1 ${REDACTED}`)
    .replace(URL_PARAM, `$1${REDACTED}`)
    .replace(JWT, REDACTED)
}

export function redact(v: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof v === 'string') return redactString(v)
  if (typeof v === 'bigint') return v.toString()
  if (v === null || typeof v !== 'object') return v
  if (seen.has(v)) return '[Circular]'
  seen.add(v)
  if (v instanceof Error) {
    const out: Record<string, unknown> = { name: v.name, message: redactString(v.message) }
    if (typeof v.stack === 'string') out.stack = redactString(v.stack)
    if (v.cause !== undefined) out.cause = redact(v.cause, seen)
    return out
  }
  if (Array.isArray(v)) return v.map((x) => redact(x, seen))
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v)) {
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(val, seen)
  }
  return out
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export function createLogger(
  level: LogLevel,
  sink: (line: string) => void = (line) => console.log(line),
): Logger {
  const emit = (lv: LogLevel) => (msg: string, data?: unknown) => {
    if (ORDER[lv] < ORDER[level]) return
    const rec: Record<string, unknown> = { level: lv, msg: redactString(msg) }
    if (data !== undefined) rec.data = redact(data)
    sink(JSON.stringify(rec))
  }
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') }
}

const HOUR_MS = 3_600_000
/** Per logger (one per process or isolate): when each throttled message was last written. */
const lastLogged = new WeakMap<Logger, Map<string, number>>()

/**
 * True at most once per `intervalMs` for (`logger`, `key`): for errors a broken setting would
 * otherwise write on every request or delivery. `now` is the caller's clock (deps.now()).
 */
export function shouldLog(logger: Logger, key: string, now: number, intervalMs = HOUR_MS): boolean {
  let seen = lastLogged.get(logger)
  if (!seen) {
    seen = new Map()
    lastLogged.set(logger, seen)
  }
  const last = seen.get(key)
  if (last !== undefined && now - last < intervalMs && now >= last) return false
  seen.set(key, now)
  return true
}
