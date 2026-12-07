import type { Context } from 'hono'

/**
 * Where the client address comes from, fixed per runtime (never chosen by the request):
 * - `cf-connecting-ip`: Workers; Cloudflare sets the header and clients cannot override it.
 * - `socket`: Node default; the TCP peer address. Every client-supplied header is ignored.
 * - `x-forwarded-for`: Node with TRUST_PROXY=1 behind a reverse proxy; the rightmost hop, which
 *   is the one the trusted proxy appended (left hops are client-controlled).
 */
export type ClientIpSource = 'cf-connecting-ip' | 'socket' | 'x-forwarded-for'

const MAX_CHARS = 64

/** @hono/node-server passes `{ incoming: IncomingMessage }` as the env. */
function socketAddress(c: Context): string | undefined {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
  return env?.incoming?.socket?.remoteAddress
}

/** Client address for rate-limit keys (not an authentication signal); `'unknown'` if absent. */
export function clientIp(c: Context, source: ClientIpSource): string {
  let ip: string | undefined
  if (source === 'cf-connecting-ip') {
    ip = c.req.header('cf-connecting-ip')?.trim()
  } else if (source === 'x-forwarded-for') {
    const hops = (c.req.header('x-forwarded-for') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    ip = hops.at(-1) ?? socketAddress(c)
  } else {
    ip = socketAddress(c)
  }
  return (ip || 'unknown').slice(0, MAX_CHARS)
}
