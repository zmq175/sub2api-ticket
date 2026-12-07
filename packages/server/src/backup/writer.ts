// Workers-safe. The chunked archive writer, independent of how its state is stored: each call of
// `stepWriter` reads a bounded amount of data and emits at most one segment (one gzip member made
// of whole tar entries), so a backup can advance one cron invocation at a time.
import type { BackupManifest, BackupSummary } from '@sub2api-ticket/shared'
import { BACKUP_MISSING_LIST_MAX } from '@sub2api-ticket/shared'
import type { Db } from '../db/schema'
import { type BlobStore, isAttachmentKey } from '../storage/types'
import { gzip } from './gzip'
import { encodeRow, readTablePage } from './rows'
import { BACKUP_TABLES, type TableSpec } from './tables'
import { TAR_EOF, tarEntry } from './tar'

export type WriterPhase = 'manifest' | 'tables' | 'attachments' | 'summary' | 'done'

/** Resumable writer state; JSON-serializable (stored in `backups.state_json`). */
export interface WriterState {
  backupId: string
  asOf: number
  phase: WriterPhase
  /** Index into `BACKUP_TABLES` of the table being written. */
  table: number
  /** Primary key of the last row written from that table; null before its first row. */
  after: unknown[] | null
  /** Number of the table's next `tables/<t>/<NNNNN>.jsonl` entry (from 1). */
  part: number
  /** Rows written per table. */
  counts: Record<string, number>
  attachments: {
    /** Id of the last attachment row handled. */
    after: string | null
    count: number
    bytes: number
    /** Storage keys whose object was missing (at most BACKUP_MISSING_LIST_MAX). */
    missing: string[]
    /**
     * Attachment rows whose storage key is not an attachment key: left out of the archive (row
     * and object), so the archive stays restorable.
     */
    skipped: number
  }
  /** Index of the next segment. */
  segment: number
  /** Written as the first segment; its `tables` and `includeAttachments` drive the later phases. */
  manifest: BackupManifest
  /** `summary.finishedAt`, set when the summary is written. */
  finishedAt: number | null
}

export interface SegmentSink {
  put(index: number, bytes: Uint8Array): Promise<void>
}

export interface StepBudget {
  /** Table or attachment pages read per step. */
  pages: number
  /** Rows (or attachments) per step. */
  rows: number
  /** Uncompressed bytes per segment (a single larger row or attachment gets a segment alone). */
  segmentBytes: number
}

export interface WriterIo {
  db: Db
  storage: BlobStore
  /** Clock for `summary.finishedAt` (defaults to Date.now). */
  now?: () => number
}

const BLOCK = 512
const enc = new TextEncoder()
const padded = (n: number) => Math.ceil(n / BLOCK) * BLOCK
const pad5 = (n: number) => {
  if (!Number.isSafeInteger(n) || n < 0 || n > 99_999)
    throw new Error(`backup: part ${n} out of range`)
  return String(n).padStart(5, '0')
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.byteLength
  }
  return out
}

export function startWriter(manifest: BackupManifest): WriterState {
  return {
    backupId: manifest.backupId,
    asOf: manifest.asOf,
    phase: 'manifest',
    table: 0,
    after: null,
    part: 1,
    counts: Object.fromEntries(manifest.tables.map((t) => [t, 0])),
    attachments: { after: null, count: 0, bytes: 0, missing: [], skipped: 0 },
    segment: 0,
    manifest,
    finishedAt: null,
  }
}

/** `summary.json` of a finished writer. */
export function summaryOf(state: WriterState): BackupSummary {
  return {
    backupId: state.backupId,
    finishedAt: state.finishedAt ?? 0,
    tables: { ...state.counts },
    attachments: {
      count: state.attachments.count,
      bytes: state.attachments.bytes,
      missing: [...state.attachments.missing],
      skipped: state.attachments.skipped,
    },
  }
}

/** Tar entries of one segment, kept as separate arrays until the segment is gzipped. */
class Segment {
  readonly parts: Uint8Array[] = []
  size = 0
  constructor(readonly max: number) {}
  /** Would an entry with `dataBytes` of data still fit? */
  fits(dataBytes: number, extra = 0): boolean {
    return this.size + BLOCK + padded(dataBytes) + extra <= this.max
  }
  add(entry: Uint8Array): void {
    this.parts.push(entry)
    this.size += entry.byteLength
  }
}

function tablesOf(state: WriterState): TableSpec[] {
  return state.manifest.tables.map((name) => {
    const spec = BACKUP_TABLES.find((t) => t.name === name)
    if (!spec) throw new Error(`backup: unknown table ${name}`)
    return spec
  })
}

/**
 * Advances the writer by one step: reads at most `budget.pages` pages and `budget.rows` rows,
 * emits at most one segment through `sink` (whole entries only; gzipped once it is complete) and
 * returns the new state. When the returned phase is `done`, the last segment holds `summary.json`
 * and the end-of-archive blocks. The input state is not modified, so a throwing step (storage or
 * database error) leaves the caller's state as it was.
 */
export async function stepWriter(
  io: WriterIo,
  input: WriterState,
  sink: SegmentSink,
  budget: StepBudget,
): Promise<WriterState> {
  const state: WriterState = structuredClone(input)
  if (state.phase === 'done') return state
  const seg = new Segment(budget.segmentBytes)
  const mtime = Math.floor(state.asOf / 1000)

  if (state.phase === 'manifest') {
    // Segment 0 holds the manifest alone.
    seg.add(tarEntry('manifest.json', enc.encode(JSON.stringify(state.manifest)), mtime))
    state.phase = 'tables'
    return flush(state, seg, sink)
  }

  let pages = 0
  let rows = 0
  let full = false
  const tables = tablesOf(state)

  while (state.phase === 'tables' && !full && pages < budget.pages && rows < budget.rows) {
    if (state.table >= tables.length) {
      state.phase = state.manifest.includeAttachments ? 'attachments' : 'summary'
      break
    }
    const spec = tables[state.table] as TableSpec
    const page = await readTablePage(io.db, spec, {
      after: state.after,
      limit: Math.min(spec.pageRows, budget.rows - rows),
      asOf: spec.asOf ? state.asOf : null,
    })
    pages++
    // Lines of this table's next entry.
    const lines: Uint8Array[] = []
    let bytes = 0
    for (const row of page.rows) {
      if (spec.name === 'attachments' && !isAttachmentKey(String(row.storage_key))) {
        // Not an attachment object (a crafted or restored row): left out of the archive, which
        // restore would refuse whole, and counted once in summary.attachments.skipped.
        state.attachments.skipped++
        state.after = spec.pk.map((c) => row[c])
        rows++
        continue
      }
      const line = enc.encode(`${encodeRow(row)}\n`)
      if (!seg.fits(bytes + line.byteLength)) {
        full = true
        // A single row larger than a whole segment goes into a segment of its own.
        if (lines.length > 0 || seg.size > 0) break
      }
      lines.push(line)
      bytes += line.byteLength
      rows++
      state.after = spec.pk.map((c) => row[c])
      state.counts[spec.name] = (state.counts[spec.name] ?? 0) + 1
      if (full) break
    }
    if (lines.length > 0) {
      seg.add(
        tarEntry(`tables/${spec.name}/${pad5(state.part)}.jsonl`, concat(lines, bytes), mtime),
      )
      state.part++
    }
    if (full) break
    if (page.last === null) {
      state.table++
      state.after = null
      state.part = 1
      if (state.table >= tables.length) {
        state.phase = state.manifest.includeAttachments ? 'attachments' : 'summary'
      }
    }
  }

  while (state.phase === 'attachments' && !full && pages < budget.pages && rows < budget.rows) {
    let q = io.db
      .selectFrom('attachments')
      .select(['id', 'storageKey'])
      .where('createdAt', '<=', state.asOf)
      .where('purgedAt', 'is', null)
    if (state.attachments.after !== null) q = q.where('id', '>', state.attachments.after)
    // Never more rows than the step may still pack, so a whole batch fits the row budget.
    const limit = Math.min(100, budget.rows - rows)
    const batch = await q.orderBy('id').limit(limit).execute()
    pages++
    for (const a of batch) {
      // A crafted or restored row must never pull a backup segment (or anything that is not an
      // attachment object) into an archive.
      if (!isAttachmentKey(a.storageKey)) {
        // Its row was left out of the table phase (and counted there).
        state.attachments.after = a.id
        continue
      }
      const obj = await io.storage.get(a.storageKey)
      if (!obj) {
        if (state.attachments.missing.length < BACKUP_MISSING_LIST_MAX) {
          state.attachments.missing.push(a.storageKey)
        }
        state.attachments.after = a.id
        continue
      }
      if (!seg.fits(obj.size) && seg.size > 0) {
        await obj.body.cancel()
        full = true
        break
      }
      const data = new Uint8Array(await new Response(obj.body).arrayBuffer())
      seg.add(tarEntry(`attachments/${a.storageKey}`, data, mtime))
      state.attachments.count++
      state.attachments.bytes += data.byteLength
      state.attachments.after = a.id
      rows++
      // An attachment larger than a segment is written alone.
      if (seg.size >= seg.max) {
        full = true
        break
      }
    }
    if (full) break
    if (batch.length < limit) state.phase = 'summary'
  }

  if (state.phase === 'summary') {
    const finishedAt = (io.now ?? Date.now)()
    const summary = summaryOf({ ...state, finishedAt })
    const data = enc.encode(JSON.stringify(summary))
    // The summary and the end blocks always go together, alone if this segment is full.
    if (seg.size === 0 || seg.fits(data.byteLength, TAR_EOF.byteLength)) {
      seg.add(tarEntry('summary.json', data, mtime))
      seg.add(TAR_EOF)
      state.finishedAt = finishedAt
      state.phase = 'done'
    }
  }
  return flush(state, seg, sink)
}

async function flush(state: WriterState, seg: Segment, sink: SegmentSink): Promise<WriterState> {
  if (seg.size === 0) return state
  const gz = await gzip(concat(seg.parts, seg.size))
  await sink.put(state.segment, gz)
  state.segment++
  return state
}
