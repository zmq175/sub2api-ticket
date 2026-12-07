// Node only (node:fs). Writes the D1 restore statements of src/backup/d1-sql.ts to a file.
import { rename, unlink } from 'node:fs/promises'
import { d1SqlStatements } from '../backup/d1-sql'
import type { Db } from '../db/schema'
import { openPartial } from './files'

/**
 * Writes `d1SqlStatements(staging, now)` to `outFile`, one `;`-terminated statement per line. The file
 * (mode 0600: it holds every row, sealed secrets included) appears only when complete: it is
 * written next to `outFile` and renamed; a failure leaves nothing behind.
 */
export async function writeD1Sql(
  staging: Db,
  outFile: string,
  now: number = Date.now(),
): Promise<{ statements: number }> {
  const { partial, fh } = await openPartial(outFile)
  let done = false
  try {
    let statements = 0
    let buf: string[] = []
    let size = 0
    for await (const s of d1SqlStatements(staging, now)) {
      buf.push(`${s};\n`)
      size += s.length
      statements++
      if (size > 1 << 20) {
        await fh.write(buf.join(''))
        buf = []
        size = 0
      }
    }
    await fh.write(buf.join(''))
    await fh.close()
    await rename(partial, outFile)
    done = true
    return { statements }
  } finally {
    if (!done) {
      await fh.close().catch(() => {})
      await unlink(partial).catch(() => {})
    }
  }
}
