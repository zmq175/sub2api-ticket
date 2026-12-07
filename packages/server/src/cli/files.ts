// Node only. Output files of the command line.
import { randomBytes } from 'node:crypto'
import { open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/** A hidden temporary file next to `out`, created owner-only (mode 0600, refuses to overwrite). */
export async function openPartial(out: string) {
  const partial = join(dirname(out), `.${basename(out)}.${randomBytes(6).toString('hex')}.partial`)
  return { partial, fh: await open(partial, 'wx', 0o600) }
}
