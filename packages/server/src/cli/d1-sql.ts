// Node only (node:fs). Writes the D1 restore statements of src/backup/d1-sql.ts to a file.
import { open } from 'node:fs/promises'
import { d1SqlStatements } from '../backup/d1-sql'
import type { Db } from '../db/schema'

/** Writes `d1SqlStatements(staging)` to `outFile`, one `;`-terminated statement per line. */
export async function writeD1Sql(staging: Db, outFile: string): Promise<{ statements: number }> {
  const fh = await open(outFile, 'w')
  try {
    let statements = 0
    let buf: string[] = []
    let size = 0
    for await (const s of d1SqlStatements(staging)) {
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
    return { statements }
  } finally {
    await fh.close()
  }
}
