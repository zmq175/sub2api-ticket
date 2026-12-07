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

  test('storage defaults to local ./data/attachments', () => {
    const e = parseEnv(base)
    expect(e.STORAGE_DRIVER).toBe('local')
    expect(e.STORAGE_DIR).toBe('./data/attachments')
    expect(e.S3_REGION).toBe('auto')
    expect(e.S3_FORCE_PATH_STYLE).toBe(true)
  })
  test('s3 driver lists missing S3 fields', () => {
    expect(() => parseEnv({ ...base, STORAGE_DRIVER: 's3' })).toThrow(
      /S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY/,
    )
  })
  test('S3_FORCE_PATH_STYLE=0 parses to false', () => {
    const s3 = {
      ...base,
      STORAGE_DRIVER: 's3',
      S3_ENDPOINT: 'http://localhost:9000',
      S3_BUCKET: 'b',
      S3_ACCESS_KEY_ID: 'a',
      S3_SECRET_ACCESS_KEY: 's',
    }
    expect(parseEnv({ ...s3, S3_FORCE_PATH_STYLE: '0' }).S3_FORCE_PATH_STYLE).toBe(false)
    expect(parseEnv({ ...s3, S3_FORCE_PATH_STYLE: 'false' }).S3_FORCE_PATH_STYLE).toBe(false)
    expect(parseEnv({ ...s3, S3_FORCE_PATH_STYLE: '1' }).S3_FORCE_PATH_STYLE).toBe(true)
    expect(() => parseEnv({ ...s3, S3_FORCE_PATH_STYLE: 'maybe' })).toThrow(/S3_FORCE_PATH_STYLE/)
  })
  test('boolean flags accept any letter case (TRUE, True, FALSE)', () => {
    const s3 = {
      ...base,
      STORAGE_DRIVER: 's3',
      S3_ENDPOINT: 'http://localhost:9000',
      S3_BUCKET: 'b',
      S3_ACCESS_KEY_ID: 'a',
      S3_SECRET_ACCESS_KEY: 's',
    }
    for (const v of ['TRUE', 'True', 'tRuE']) {
      expect(parseEnv({ ...s3, S3_FORCE_PATH_STYLE: v }).S3_FORCE_PATH_STYLE).toBe(true)
      expect(parseEnv({ ...base, TRUST_PROXY: v }).TRUST_PROXY).toBe(true)
    }
    for (const v of ['FALSE', 'False']) {
      expect(parseEnv({ ...s3, S3_FORCE_PATH_STYLE: v }).S3_FORCE_PATH_STYLE).toBe(false)
    }
    expect(() => parseEnv({ ...s3, S3_FORCE_PATH_STYLE: 'YES' })).toThrow(/S3_FORCE_PATH_STYLE/)
  })
  test('TRUST_PROXY defaults to false; 1/true enable it', () => {
    expect(parseEnv(base).TRUST_PROXY).toBe(false)
    expect(parseEnv({ ...base, TRUST_PROXY: '' }).TRUST_PROXY).toBe(false)
    expect(parseEnv({ ...base, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(true)
    expect(parseEnv({ ...base, TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true)
    expect(parseEnv({ ...base, TRUST_PROXY: '0' }).TRUST_PROXY).toBe(false)
    expect(() => parseEnv({ ...base, TRUST_PROXY: 'yes' })).toThrow(/TRUST_PROXY/)
  })
  test('unknown STORAGE_DRIVER rejected', () => {
    expect(() => parseEnv({ ...base, STORAGE_DRIVER: 'ftp' })).toThrow(/STORAGE_DRIVER/)
  })
})
