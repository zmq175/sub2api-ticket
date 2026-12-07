import { Hono } from 'hono'
import { describe, expect, test } from 'vitest'
import { type ClientIpSource, clientIp } from '../src/security/client-ip'

/** Echoes clientIp() for a request; `socket` fakes @hono/node-server's `env.incoming.socket`. */
async function ipFor(
  source: ClientIpSource,
  headers: Record<string, string>,
  socket?: string,
): Promise<string> {
  const app = new Hono()
  app.get('/', (c) => c.text(clientIp(c, source)))
  const env = socket === undefined ? undefined : { incoming: { socket: { remoteAddress: socket } } }
  return (await app.request('/', { headers }, env)).text()
}

const SPOOF = {
  'cf-connecting-ip': '1.1.1.1',
  'x-real-ip': '2.2.2.2',
  'x-forwarded-for': '3.3.3.3, 4.4.4.4',
}

describe('clientIp', () => {
  test('socket (Node default): ignores every client-supplied header', async () => {
    expect(await ipFor('socket', SPOOF, '10.0.0.9')).toBe('10.0.0.9')
    expect(await ipFor('socket', SPOOF)).toBe('unknown')
  })

  test('x-forwarded-for (Node, TRUST_PROXY=1): rightmost hop, the one the proxy appended', async () => {
    expect(await ipFor('x-forwarded-for', SPOOF, '10.0.0.9')).toBe('4.4.4.4')
    expect(await ipFor('x-forwarded-for', { 'x-forwarded-for': ' 5.5.5.5 ,, ' }, '10.0.0.9')).toBe(
      '5.5.5.5',
    )
    // no XFF: falls back to the socket, never to cf-connecting-ip / x-real-ip
    expect(
      await ipFor(
        'x-forwarded-for',
        { 'cf-connecting-ip': '1.1.1.1', 'x-real-ip': '2.2.2.2' },
        '10.0.0.9',
      ),
    ).toBe('10.0.0.9')
  })

  test('cf-connecting-ip (Workers): the header Cloudflare sets, nothing else', async () => {
    expect(await ipFor('cf-connecting-ip', SPOOF)).toBe('1.1.1.1')
    expect(await ipFor('cf-connecting-ip', { 'x-forwarded-for': '3.3.3.3' })).toBe('unknown')
  })

  test('result is capped for use in a key', async () => {
    expect((await ipFor('cf-connecting-ip', { 'cf-connecting-ip': 'a'.repeat(500) })).length).toBe(
      64,
    )
  })
})
