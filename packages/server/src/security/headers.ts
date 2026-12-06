import type { MiddlewareHandler } from 'hono'

export function securityHeaders(sub2apiOrigin: string): MiddlewareHandler {
  const csp = [
    "default-src 'self'",
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self'",
    `frame-ancestors ${sub2apiOrigin}`,
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ')
  return async (c, next) => {
    await next()
    c.res.headers.set('Content-Security-Policy', csp)
    c.res.headers.set('Referrer-Policy', 'no-referrer')
    c.res.headers.set('X-Content-Type-Options', 'nosniff')
  }
}
