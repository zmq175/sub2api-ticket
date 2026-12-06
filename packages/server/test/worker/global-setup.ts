// Runs in Node (not workerd): starts a plain SMTP server on 127.0.0.1 for test/worker/mail.test.ts.
// The server answers DATA with "queued as <sha-256 of the received body>" so the Worker can verify
// byte-exact delivery without any side channel.
import { createHash } from 'node:crypto'
import type { AddressInfo, Server } from 'node:net'
import { SMTPServer } from 'smtp-server'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    smtpPort: number
  }
}

export default async function setup(project: TestProject) {
  const server = new SMTPServer({
    logger: false,
    disableReverseLookup: true,
    authOptional: true,
    hideSTARTTLS: true,
    onData(stream, _session, cb) {
      const hash = createHash('sha256')
      stream.on('data', (c: Buffer) => hash.update(c))
      stream.on('end', () => cb(null, `queued as ${hash.digest('hex')}`))
    },
  })
  server.on('error', () => {})
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = ((server as unknown as { server: Server }).server.address() as AddressInfo).port
  project.provide('smtpPort', port)
  return () => new Promise<void>((r) => server.close(() => r()))
}
