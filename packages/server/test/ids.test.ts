import { expect, test } from 'vitest'
import { formatTicketNo, uuidv7 } from '../src/ids'

test('formatTicketNo pads to 6 digits', () => {
  expect(formatTicketNo(123)).toBe('#000123')
  expect(formatTicketNo(1234567)).toBe('#1234567')
})

test('uuidv7 has version/variant bits and sorts in generation order', () => {
  const ids = Array.from({ length: 1000 }, () => uuidv7())
  for (const id of ids)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect([...ids].sort()).toEqual(ids)
  expect(new Set(ids).size).toBe(1000)
})
