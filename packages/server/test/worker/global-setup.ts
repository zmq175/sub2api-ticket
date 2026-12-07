// Runs in Node (not workerd):
// - starts a plain SMTP server on 127.0.0.1 for test/worker/mail.test.ts. The server answers DATA
//   with "queued as <sha-256 of the received body>" so the Worker can verify byte-exact delivery
//   without any side channel;
// - builds the seed archive of the cross-platform round trip (SQLite → `backupToFile` →
//   `restore --to-d1-sql`) for test/worker/d1-restore.test.ts: its D1 SQL and the expected data.
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo, Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SMTPServer } from 'smtp-server'
import type { TestProject } from 'vitest/node'
import { backupToFile } from '../../src/cli/backup'
import { restoreArchive } from '../../src/cli/restore'
import { createSqliteDb } from '../../src/db/dialects'
import { migrateNode } from '../../src/db/migrate'
import { migrationsDir } from '../../src/db/migrations-dir'
import { dumpWithoutLinks } from '../fixtures/backup-seed'
import { seedDataset } from '../fixtures/seed-dataset'

declare module 'vitest' {
  export interface ProvidedContext {
    smtpPort: number
    /** `restore --to-d1-sql` of the seed archive. */
    seedD1Sql: string
    /** `dumpWithoutLinks` of the seeded SQLite database the archive was made from. */
    seedCanonical: Record<string, string[]>
  }
}

const SEED_SECRET = 'd1-restore-secret-d1-restore-secret-0123'

async function provideSeed(project: TestProject): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'st-d1-seed-'))
  const db = createSqliteDb(join(dir, 'seed.db'))
  try {
    await migrateNode(db, 'sqlite', migrationsDir('sqlite'))
    await seedDataset(db, SEED_SECRET)
    const archive = join(dir, 'seed.tar.gz')
    await backupToFile({
      env: { APP_SECRET: SEED_SECRET },
      out: archive,
      includeAttachments: false,
      source: { db, dialect: 'sqlite' },
      storage: null,
    })
    const sqlFile = join(dir, 'seed.sql')
    await restoreArchive({
      file: archive,
      env: { APP_SECRET: SEED_SECRET },
      force: false,
      dropSecrets: false,
      skipAttachments: true,
      check: false,
      toD1Sql: sqlFile,
      tmpDir: dir,
      log: () => {},
      storage: null,
    })
    project.provide('seedD1Sql', readFileSync(sqlFile, 'utf8'))
    project.provide('seedCanonical', await dumpWithoutLinks(db))
  } finally {
    await db.destroy()
    rmSync(dir, { recursive: true, force: true })
  }
}

export default async function setup(project: TestProject) {
  await provideSeed(project)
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
