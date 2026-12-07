// Node-only test helpers: read a whole `.tar.gz` backup into entries, and write entries back out
// (to build valid, crafted or damaged archives).
import { readFileSync, writeFileSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'
import { canonicalDump } from '../../src/backup/canonical'
import { parseTar, TAR_EOF, tarEntry } from '../../src/backup/tar'
import type { Db } from '../../src/db/schema'

export interface Entry {
  name: string
  data: Uint8Array
}

const enc = new TextEncoder()
const dec = new TextDecoder()

async function* once(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield data
}

export async function readArchiveFile(file: string): Promise<Entry[]> {
  const out: Entry[] = []
  for await (const e of parseTar(once(new Uint8Array(gunzipSync(readFileSync(file)))))) out.push(e)
  return out
}

/** One gzip member: entries in order, then the end-of-archive blocks. */
export function writeArchiveFile(file: string, entries: Entry[]): void {
  // A name starting with "\0raw:" carries a ready-made tar entry (crafted headers in tests).
  const parts = entries.map((e) =>
    e.name.startsWith('\u0000raw:') ? e.data : tarEntry(e.name, e.data, 1_700_000_000),
  )
  writeFileSync(file, gzipSync(Buffer.concat([...parts, TAR_EOF])))
}

export const jsonEntry = (name: string, v: unknown): Entry => ({
  name,
  data: enc.encode(JSON.stringify(v)),
})

export const entryJson = (e: Entry | undefined): Record<string, unknown> => {
  if (!e) throw new Error('entry missing')
  return JSON.parse(dec.decode(e.data)) as Record<string, unknown>
}

/** JSONL entry from rows (each line ends with `\n`). */
export const jsonlEntry = (name: string, rows: Record<string, unknown>[]): Entry => ({
  name,
  data: enc.encode(rows.map((r) => `${JSON.stringify(r)}\n`).join('')),
})

export const jsonlRows = (e: Entry): Record<string, unknown>[] =>
  dec
    .decode(e.data)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)

/** Reads `src`, lets `edit` change the entry list, writes the result to `out`. */
export async function rewriteArchive(
  src: string,
  out: string,
  edit: (entries: Entry[]) => Entry[],
): Promise<string> {
  writeArchiveFile(out, edit(await readArchiveFile(src)))
  return out
}

/**
 * `canonicalDump` without the `links` settings row: every restore rewrites it (ruling T6-3), so
 * restored data equals its source everywhere else.
 */
export async function dumpWithoutLinks(db: Db): Promise<Record<string, string[]>> {
  const d = await canonicalDump(db)
  d.settings = (d.settings ?? []).filter((l) => !l.startsWith('{"key":"links",'))
  return d
}

/** The `links` generation stored in `db` (null when there is no row). */
export async function linkGeneration(db: Db): Promise<number | null> {
  const row = await db
    .selectFrom('settings')
    .select('valueJson')
    .where('key', '=', 'links')
    .executeTakeFirst()
  return row ? (JSON.parse(row.valueJson) as { generation: number }).generation : null
}
