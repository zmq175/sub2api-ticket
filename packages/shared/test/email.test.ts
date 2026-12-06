import { expect, test } from 'vitest'
import { EmailSettingsPut, ExchangeBody, NotificationSettings } from '../src/index'

const put = {
  enabled: false,
  provider: null,
  fromName: '',
  fromAddress: '',
  replyTo: '',
  smtp: null,
}

test('EmailSettingsPut rejects unknown keys', () => {
  expect(EmailSettingsPut.safeParse(put).success).toBe(true)
  expect(EmailSettingsPut.safeParse({ ...put, extra: 1 }).success).toBe(false)
  expect(
    EmailSettingsPut.safeParse({
      ...put,
      smtp: { host: 'h', port: 25, secure: 'none', username: '' },
    }).success,
  ).toBe(true)
  expect(EmailSettingsPut.safeParse({ ...put, fromAddress: 'nope' }).success).toBe(false)
  expect(
    EmailSettingsPut.safeParse({ ...put, smtp: { host: 'h', port: 0, secure: 'tls' } }).success,
  ).toBe(false)
})

test('NotificationSettings bounds', () => {
  const ok = {
    linksEnabled: true,
    coalesceSeconds: 120,
    siteName: 'x',
    openInSiteUrl: 'https://a.test',
    defaultLocale: 'zh',
  }
  expect(NotificationSettings.safeParse(ok).success).toBe(true)
  expect(NotificationSettings.safeParse({ ...ok, coalesceSeconds: 601 }).success).toBe(false)
  expect(NotificationSettings.safeParse({ ...ok, coalesceSeconds: -1 }).success).toBe(false)
  expect(NotificationSettings.safeParse({ ...ok, coalesceSeconds: 1.5 }).success).toBe(false)
  expect(NotificationSettings.safeParse({ ...ok, siteName: '' }).success).toBe(false)
  expect(NotificationSettings.safeParse({ ...ok, openInSiteUrl: 'ftp://a.test' }).success).toBe(
    false,
  )
  expect(NotificationSettings.safeParse({ ...ok, defaultLocale: 'fr' }).success).toBe(false)
  expect(NotificationSettings.safeParse({ ...ok, extra: 1 }).success).toBe(false)
})

test('ExchangeBody accepts optional lang', () => {
  expect(ExchangeBody.parse({ token: 't', lang: 'zh-CN' }).lang).toBe('zh-CN')
  expect(ExchangeBody.parse({ token: 't' }).lang).toBeUndefined()
  expect(ExchangeBody.safeParse({ token: 't', lang: 'x'.repeat(17) }).success).toBe(false)
})
