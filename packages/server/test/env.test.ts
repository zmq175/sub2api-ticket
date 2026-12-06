import { describe, expect, test } from 'vitest'
import { parseEnv } from '../src/env'

const base = {
  SUB2API_BASE_URL: 'https://a.co/',
  PUBLIC_URL: 'https://t.example.com',
  APP_SECRET: 'x'.repeat(32),
  DB_DRIVER: 'sqlite',
}

describe('parseEnv', () => {
  test('missing APP_SECRET and PUBLIC_URL names both fields', () => {
    expect(() => parseEnv({ SUB2API_BASE_URL: 'https://a.co', DB_DRIVER: 'sqlite' })).toThrow(
      /APP_SECRET[\s\S]*PUBLIC_URL|PUBLIC_URL[\s\S]*APP_SECRET/,
    )
  })
  test('strips trailing slash and applies defaults', () => {
    const e = parseEnv(base)
    expect(e.SUB2API_BASE_URL).toBe('https://a.co')
    expect(e.SQLITE_PATH).toBe('./data/tickets.db')
    expect(e.PORT).toBe(8080)
    expect(e.LOG_LEVEL).toBe('info')
    expect(e.BOOTSTRAP_ADMIN_EMAILS).toEqual([])
  })
  test('parses admin emails lowercased', () => {
    expect(
      parseEnv({ ...base, BOOTSTRAP_ADMIN_EMAILS: ' A@x.co, b@Y.co ,' }).BOOTSTRAP_ADMIN_EMAILS,
    ).toEqual(['a@x.co', 'b@y.co'])
  })
  test('short secret rejected; postgres requires DATABASE_URL', () => {
    expect(() => parseEnv({ ...base, APP_SECRET: 'short' })).toThrow(/APP_SECRET/)
    expect(() => parseEnv({ ...base, DB_DRIVER: 'postgres' })).toThrow(/DATABASE_URL/)
  })
  test('postgres without DATABASE_URL is listed alongside other failures', () => {
    expect(() => parseEnv({ SUB2API_BASE_URL: 'https://a.co', DB_DRIVER: 'postgres' })).toThrow(
      /PUBLIC_URL.*APP_SECRET.*DATABASE_URL/,
    )
  })
  test('non-http schemes rejected', () => {
    expect(() => parseEnv({ ...base, SUB2API_BASE_URL: 'ftp://a.co' })).toThrow(/SUB2API_BASE_URL/)
    expect(() => parseEnv({ ...base, PUBLIC_URL: 'ftp://a.co' })).toThrow(/PUBLIC_URL/)
  })
})
