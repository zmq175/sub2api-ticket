// Workers-only SmtpSocket over `cloudflare:sockets`. Import it only from runtime/worker.ts and
// workerd tests: Node cannot resolve `cloudflare:sockets`.
import { connect } from 'cloudflare:sockets'
import { type SmtpConnect, SmtpError, type SmtpSecure, type SmtpSocket } from './smtp'

export type WorkerConnectImpl = (address: SocketAddress, options?: SocketOptions) => Socket

const SECURE_TRANSPORT: Record<SmtpSecure, 'on' | 'starttls' | 'off'> = {
  tls: 'on',
  starttls: 'starttls',
  none: 'off',
}

class WorkerSocket implements SmtpSocket {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>

  constructor(private readonly sock: Socket) {
    this.reader = sock.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>
    this.writer = sock.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>
  }

  async read(): Promise<Uint8Array | null> {
    const { done, value } = await this.reader.read()
    if (done) return null
    return value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer)
  }

  write(b: Uint8Array): Promise<void> {
    return this.writer.write(b)
  }

  async startTls(): Promise<SmtpSocket> {
    // The plaintext streams die with the upgrade; release our locks first, then read and write
    // only through the new socket's streams. Nothing is pending here: smtpSend reads the 220
    // before upgrading and drops any bytes it buffered.
    this.reader.releaseLock()
    this.writer.releaseLock()
    return new WorkerSocket(this.sock.startTls())
  }

  async close(): Promise<void> {
    await this.sock.close().catch(() => {})
  }
}

/** Builds a Workers SmtpConnect over `connectImpl` (injectable for tests). */
export function createWorkerConnect(connectImpl: WorkerConnectImpl): SmtpConnect {
  return async ({ host, port, secure }) => {
    // Platform limit: outbound port 25 is always blocked on Workers.
    if (port === 25) throw new SmtpError('port 25 is blocked on Workers', null, true, true)
    const sock = connectImpl(
      { hostname: host, port },
      { secureTransport: SECURE_TRANSPORT[secure], allowHalfOpen: false },
    )
    try {
      // connect() returns at once; a refused connection (or failed TLS) surfaces here.
      await sock.opened
    } catch (e) {
      sock.close().catch(() => {})
      throw e
    }
    return new WorkerSocket(sock)
  }
}

/** Default Workers connector (certificates are always verified by the platform). */
export const connectWorker: SmtpConnect = createWorkerConnect(connect)
