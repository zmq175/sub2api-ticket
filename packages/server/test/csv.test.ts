import { describe, expect, test } from 'vitest'
import { CSV_MAX_ROWS, CSV_TRUNCATED_NOTICE, capRows, toCsv } from '../src/domain/csv'

const BOM = '﻿'

describe('toCsv', () => {
  test('starts with a BOM, ends every line (the last too) with CRLF', () => {
    const out = toCsv([
      ['a', 'b'],
      ['1', '2'],
    ])
    expect(out).toBe(`${BOM}a,b\r\n1,2\r\n`)
    expect(toCsv([])).toBe(BOM)
  })

  test('cells starting with = + - @ tab or CR get a leading apostrophe', () => {
    const out = toCsv([['=1+1', '+x', '-x', '@x', '\tx', '\rx', 'ok', 'a=b', '']])
    expect(out).toBe(`${BOM}'=1+1,'+x,'-x,'@x,'\tx,"'\rx",ok,a=b,\r\n`)
  })

  test('commas, quotes and line breaks are quoted; quotes are doubled', () => {
    const out = toCsv([['a,b', 'say "hi"', 'line1\nline2', 'cr\rlf', 'plain']])
    expect(out).toBe(`${BOM}"a,b","say ""hi""","line1\nline2","cr\rlf",plain\r\n`)
  })

  test('a formula that also needs quoting is prefixed inside the quotes', () => {
    expect(toCsv([['=HYPERLINK("x"),1']])).toBe(`${BOM}"'=HYPERLINK(""x""),1"\r\n`)
  })
})

describe('capRows', () => {
  test('keeps at most CSV_MAX_ROWS rows and then appends the truncation notice', () => {
    expect(CSV_MAX_ROWS).toBe(10_000)
    const rows = Array.from({ length: CSV_MAX_ROWS + 1 }, (_, i) => [String(i)])
    const capped = capRows(rows)
    expect(capped).toHaveLength(CSV_MAX_ROWS + 1)
    expect(capped[CSV_MAX_ROWS - 1]).toEqual([String(CSV_MAX_ROWS - 1)])
    expect(capped.at(-1)).toEqual([CSV_TRUNCATED_NOTICE])
    expect(CSV_TRUNCATED_NOTICE).toContain('已截断')
  })

  test('exactly CSV_MAX_ROWS rows are not truncated', () => {
    const rows = Array.from({ length: CSV_MAX_ROWS }, (_, i) => [String(i)])
    expect(capRows(rows)).toEqual(rows)
  })
})
