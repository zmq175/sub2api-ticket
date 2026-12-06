// Node-only SmtpSocket over node:net / node:tls. Never import this from the Workers entry.
import net from 'node:net'
import tls from 'node:tls'
import type { SmtpConnect, SmtpSocket } from './smtp'

export interface NodeConnectOptions {
  /** Extra trusted CA(s), e.g. a self-signed test CA. The system store is used otherwise. */
  ca?: string | Buffer
  /** Defaults to true. Only tests should ever turn this off. */
  rejectUnauthorized?: boolean
  /** TCP/TLS connect timeout (ms), so an abandoned attempt does not linger. Default 30 s. */
  connectTimeoutMs?: number
}

class NodeSocket implements SmtpSocket {
  private chunks: Uint8Array[] = []
  private waiter: ((v: Uint8Array | null) => void) | null = null
  private failWaiter: ((e: Error) => void) | null = null
  private ended = false
  private error: Error | null = null
  private readonly onData = (c: Buffer) => {
    const chunk = new Uint8Array(c.buffer, c.byteOffset, c.byteLength)
    if (this.waiter) this.settle(chunk)
    else this.chunks.push(chunk)
  }
  private readonly onEnd = () => {
    this.ended = true
    if (this.waiter) this.settle(null)
  }
  private readonly onError = (e: Error) => {
    this.error = e
    const fail = this.failWaiter
    this.waiter = null
    this.failWaiter = null
    fail?.(e)
  }

  constructor(
    private readonly sock: net.Socket,
    private readonly host: string,
    private readonly opts: NodeConnectOptions,
  ) {
    sock.on('data', this.onData)
    sock.on('end', this.onEnd)
    sock.on('close', this.onEnd)
    sock.on('error', this.onError)
  }

  private settle(v: Uint8Array | null): void {
    const w = this.waiter
    this.waiter = null
    this.failWaiter = null
    w?.(v)
  }

  read(): Promise<Uint8Array | null> {
    const c = this.chunks.shift()
    if (c) return Promise.resolve(c)
    if (this.error) return Promise.reject(this.error)
    if (this.ended) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      this.waiter = resolve
      this.failWaiter = reject
    })
  }

  write(b: Uint8Array): Promise<void> {
    if (this.error) return Promise.reject(this.error)
    return new Promise((resolve, reject) => {
      this.sock.write(b, (err) => (err ? reject(err) : resolve()))
    })
  }

  async startTls(): Promise<SmtpSocket> {
    // Detach from the plaintext stream; anything still buffered here is dropped with it.
    this.sock.off('data', this.onData)
    this.sock.off('end', this.onEnd)
    this.sock.off('close', this.onEnd)
    this.sock.off('error', this.onError)
    // From here the TLS socket reports errors; keep a stray raw-socket error from crashing.
    this.sock.on('error', () => {})
    this.chunks = []
    const secured = await tlsConnect(this.host, this.opts, { socket: this.sock })
    return new NodeSocket(secured, this.host, this.opts)
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.sock.destroyed) return resolve()
      const t = setTimeout(() => this.sock.destroy(), 1_000)
      t.unref?.()
      this.sock.once('close', () => {
        clearTimeout(t)
        resolve()
      })
      this.sock.end()
    })
  }
}

function tlsConnect(
  host: string,
  opts: NodeConnectOptions,
  target: { socket: net.Socket } | { port: number },
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({
      ...target,
      host,
      // SNI must be a hostname (RFC 6066); certificate identity is still checked against `host`.
      servername: net.isIP(host) ? undefined : host,
      ca: opts.ca,
      rejectUnauthorized: opts.rejectUnauthorized ?? true,
    })
    const onError = (e: Error) => {
      s.destroy()
      reject(e)
    }
    s.once('error', onError)
    s.setTimeout(opts.connectTimeoutMs ?? 30_000, () => onError(new Error('TLS connect timed out')))
    s.once('secureConnect', () => {
      s.off('error', onError)
      s.setTimeout(0)
      resolve(s)
    })
  })
}

function netConnect(host: string, port: number, opts: NodeConnectOptions): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port })
    const onError = (e: Error) => {
      s.destroy()
      reject(e)
    }
    s.once('error', onError)
    s.setTimeout(opts.connectTimeoutMs ?? 30_000, () => onError(new Error('connect timed out')))
    s.once('connect', () => {
      s.off('error', onError)
      s.setTimeout(0)
      resolve(s)
    })
  })
}

/** Builds a Node SmtpConnect. Certificates are verified unless explicitly disabled. */
export function createNodeConnect(opts: NodeConnectOptions = {}): SmtpConnect {
  return async ({ host, port, secure }) => {
    const sock =
      secure === 'tls' ? await tlsConnect(host, opts, { port }) : await netConnect(host, port, opts)
    sock.setNoDelay(true)
    return new NodeSocket(sock, host, opts)
  }
}

/** Default Node connector: system CA store, certificate and hostname verification on. */
export const connectNode: SmtpConnect = createNodeConnect()
