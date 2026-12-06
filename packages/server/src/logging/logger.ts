export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface Logger {
  debug(msg: string, data?: unknown): void
  info(msg: string, data?: unknown): void
  warn(msg: string, data?: unknown): void
  error(msg: string, data?: unknown): void
}

const REDACTED = '[REDACTED]'
const SENSITIVE_KEY = /token|authorization|password|passwd|secret|api[-_]?key|cookie|credential/i
const URL_PARAM =
  /([?&](?:[\w.-]*(?:token|secret|password|api[-_]?key|key|code|sig|signature)[\w.-]*)=)[^&#\s"']*/gi
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]+/gi

function redactString(s: string): string {
  return s.replace(BEARER, `$1 ${REDACTED}`).replace(URL_PARAM, `$1${REDACTED}`)
}

export function redact(v: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof v === 'string') return redactString(v)
  if (v === null || typeof v !== 'object') return v
  if (seen.has(v)) return '[Circular]'
  seen.add(v)
  if (v instanceof Error) return { name: v.name, message: redactString(v.message) }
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
