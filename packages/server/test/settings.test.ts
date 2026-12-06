import { afterAll, describe, expect, test } from 'vitest'
import { getAttachmentSettings } from '../src/domain/settings'
import { closeAll, createTestContext, dialectsUnderTest, loginAs } from './helpers'

afterAll(closeAll)

const MiB = 1024 * 1024
const DEFAULTS = {
  maxBytes: 10 * MiB,
  maxPerMessage: 6,
  dailyBytesPerUser: 100 * MiB,
  clientCompression: true,
}

describe.each(dialectsUnderTest())('attachment settings (%s)', (d) => {
  async function setup() {
    const c = await createTestContext({ dialect: d })
    const admin = await loginAs(c, { id: 1, email: 'admin@x.com', role: 'admin' })
    const user = await loginAs(c, { id: 2, email: 'u@x.com' })
    const agent = await loginAs(c, { id: 3, email: 'a@x.com', role: 'agent' })
    const req = (s: { session: string }, method: string, body?: unknown) =>
      c.app.request('/api/admin/settings/attachments', {
        method,
        headers: { authorization: `Bearer ${s.session}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    return { ...c, admin, user, agent, req }
  }

  test('defaults when unset or invalid json', async () => {
    const { db, req, admin } = await setup()
    expect(await getAttachmentSettings(db)).toEqual(DEFAULTS)
    const r = await req(admin, 'GET')
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual(DEFAULTS)
    const put = (valueJson: string) =>
      db
        .insertInto('settings')
        .values({ key: 'attachments', valueJson, updatedAt: 1 })
        .onConflict((oc) => oc.column('key').doUpdateSet({ valueJson }))
        .execute()
    await put('{not json')
    expect(await getAttachmentSettings(db)).toEqual(DEFAULTS)
    await put(JSON.stringify({ maxBytes: 999_999_999_999 }))
    expect(await getAttachmentSettings(db)).toEqual(DEFAULTS)
    await put(JSON.stringify({ maxPerMessage: 3 }))
    expect(await getAttachmentSettings(db)).toEqual({ ...DEFAULTS, maxPerMessage: 3 })
  })

  test('put requires the complete settings object: no defaults, no unknown keys', async () => {
    const { db, req, admin } = await setup()
    const full = {
      maxBytes: 5 * MiB,
      maxPerMessage: 4,
      dailyBytesPerUser: 50 * MiB,
      clientCompression: false,
    }
    expect((await req(admin, 'PUT', full)).status).toBe(200)
    for (const k of Object.keys(full)) {
      const partial: Record<string, unknown> = { ...full, maxPerMessage: 9 }
      delete partial[k]
      const r = await req(admin, 'PUT', partial)
      expect(r.status).toBe(400)
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED')
    }
    const extra = await req(admin, 'PUT', { ...full, maxPerMessage: 9, extra: 1 })
    expect(extra.status).toBe(400)
    expect(await getAttachmentSettings(db)).toEqual(full)
  })

  test('put validates bounds and writes audit', async () => {
    const { db, req, admin } = await setup()
    const bad = await req(admin, 'PUT', { ...DEFAULTS, maxBytes: 26 * MiB })
    expect(bad.status).toBe(400)
    expect(await db.selectFrom('auditLogs').selectAll().execute()).toHaveLength(0)

    const next = {
      maxBytes: 5 * MiB,
      maxPerMessage: 4,
      dailyBytesPerUser: 50 * MiB,
      clientCompression: false,
    }
    const ok = await req(admin, 'PUT', next)
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual(next)
    expect(await getAttachmentSettings(db)).toEqual(next)
    const again = await req(admin, 'PUT', { ...next, maxPerMessage: 5 })
    expect(again.status).toBe(200)
    const audits = await db
      .selectFrom('auditLogs')
      .selectAll()
      .where('action', '=', 'settings.update')
      .execute()
    expect(audits).toHaveLength(2)
    expect(audits[0]).toMatchObject({
      targetType: 'settings',
      targetId: 'attachments',
      actorId: admin.userId,
    })
    expect(JSON.parse(audits[0]?.dataJson as string)).toEqual(next)
  })

  test('non-admin cannot read or write settings', async () => {
    const { req, user, agent } = await setup()
    for (const s of [user, agent]) {
      expect((await req(s, 'GET')).status).toBe(403)
      expect((await req(s, 'PUT', DEFAULTS)).status).toBe(403)
    }
  })
})
