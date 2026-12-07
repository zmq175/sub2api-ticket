import type { MiddlewareHandler } from 'hono'

export function securityHeaderValues(sub2apiOrigin: string): Record<string, string> {
  const csp = [
    "default-src 'self'",
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' https://challenges.cloudflare.com",
    'frame-src https://challenges.cloudflare.com',
    "connect-src 'self'",
    `frame-ancestors ${sub2apiOrigin}`,
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ')
  return {
    'Content-Security-Policy': csp,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  }
}

export function securityHeaders(sub2apiOrigin: string): MiddlewareHandler {
  const values = securityHeaderValues(sub2apiOrigin)
  return async (c, next) => {
    await next()
    for (const [k, v] of Object.entries(values)) {
      // A route that set its own CSP (e.g. the file endpoint) keeps it.
      if (k === 'Content-Security-Policy' && c.res.headers.has(k)) continue
      c.res.headers.set(k, v)
    }
  }
}
