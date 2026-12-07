/**
 * CSV for spreadsheet apps: UTF-8 with a BOM (so Excel picks the encoding), CRLF after every row,
 * RFC 4180 quoting, and formula-injection defence: a cell starting with = + - @ tab or CR gets a
 * leading apostrophe, so it is shown as text instead of being evaluated.
 */

/** Most data rows one export holds; more are cut and `CSV_TRUNCATED_NOTICE` is the last row. */
export const CSV_MAX_ROWS = 10_000
export const CSV_TRUNCATED_NOTICE = `已截断：仅导出前 ${CSV_MAX_ROWS} 行 / Truncated: only the first ${CSV_MAX_ROWS} rows are exported`

const BOM = '﻿'
const FORMULA_START = /^[=+\-@\t\r]/
const NEEDS_QUOTES = /[",\r\n]/

function cell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value
  return NEEDS_QUOTES.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

export function toCsv(rows: string[][]): string {
  return BOM + rows.map((r) => `${r.map(cell).join(',')}\r\n`).join('')
}

/**
 * At most `CSV_MAX_ROWS` data rows (header excluded); when `rows` has more, the first
 * `CSV_MAX_ROWS` followed by the truncation notice. Callers read one row past the limit to know.
 */
export function capRows(rows: string[][]): string[][] {
  return rows.length > CSV_MAX_ROWS
    ? [...rows.slice(0, CSV_MAX_ROWS), [CSV_TRUNCATED_NOTICE]]
    : rows
}

/** `Content-Type` and `Content-Disposition` for a CSV download named `filename` (ASCII). */
export function csvHeaders(filename: string): Record<string, string> {
  return {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="${filename}"`,
  }
}
