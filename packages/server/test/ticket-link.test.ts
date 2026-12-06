import { describe, expect, test } from 'vitest'
import { deriveKey } from '../src/security/derive-key'
import {
  LINK_TTL_MS,
  signTicketLink,
  signUnsubscribe,
  UNSUBSCRIBE_PREFS,
  verifyTicketLink,
  verifyUnsubscribe,
} from '../src/security/ticket-link'

const SECRET = 'test-secret-test-secret-test-secret-0123'
const OTHER = 'other-secret-other-secret-other-secret-99'
const T_A = '0190a000-0000-7000-8000-00000000000a'
const T_B = '0190a000-0000-7000-8000-00000000000b'
const U_1 = '0190b000-0000-7000-8000-000000000001'
const U_2 = '0190b000-0000-7000-8000-000000000002'
const NOW = 1_700_000_000_000

function b64u(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
const enc = (s: string) => b64u(new TextEncoder().encode(s))
const dec = (s: string) =>
  new TextDecoder().decode(
    Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0)),
  )

/** HMAC-SHA256 over `data` with the HKDF key for `info`, optionally truncated. */
async function macWith(info: string, data: string, bytes = 32): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    (await deriveKey(SECRET, info)) as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)))
  return b64u(sig.slice(0, bytes))
}

describe('ticket link codes', () => {
  const exp = NOW + LINK_TTL_MS

  test('LINK_TTL_MS is 14 days', () => {
    expect(LINK_TTL_MS).toBe(14 * 24 * 60 * 60 * 1000)
  })

  test('link code round trip', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp })
    expect(k).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(k.length).toBeGreaterThanOrEqual(10)
    expect(k.length).toBeLessThanOrEqual(300) // LinkExchangeBody.k
    expect(await verifyTicketLink(SECRET, k, NOW)).toEqual({ ticketId: T_A, userId: U_1 })
    expect(await verifyTicketLink(SECRET, k, exp)).toEqual({ ticketId: T_A, userId: U_1 })
    // documented layout: base64url("{exp36}.{ticketId}.{userId}.{mac16 base64url}")
    const parts = dec(k).split('.')
    expect(parts).toHaveLength(4)
    expect(parts[0]).toBe(exp.toString(36))
    expect(parts[1]).toBe(T_A)
    expect(parts[2]).toBe(U_1)
    expect(parts[3]).toBe(await macWith('ticket-link', `${parts[0]}.${T_A}.${U_1}`, 16))
  })

  test('expired', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp })
    expect(await verifyTicketLink(SECRET, k, exp + 1)).toBe('expired')
    // a forged code is never reported as merely expired
    const p = dec(k).split('.')
    const forged = enc(`${(NOW - 1).toString(36)}.${p[1]}.${p[2]}.${p[3]}`)
    expect(await verifyTicketLink(SECRET, forged, NOW)).toBeNull()
  })

  test('tampered', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp })
    const p = dec(k).split('.')
    // extend the expiry
    expect(
      await verifyTicketLink(SECRET, enc(`${(exp * 2).toString(36)}.${p[1]}.${p[2]}.${p[3]}`), NOW),
    ).toBeNull()
    // flip a MAC character
    const mac = p[3] as string
    const flipped = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1)
    expect(
      await verifyTicketLink(SECRET, enc(`${p[0]}.${p[1]}.${p[2]}.${flipped}`), NOW),
    ).toBeNull()
    // signed with another secret
    expect(await verifyTicketLink(OTHER, k, NOW)).toBeNull()
  })

  test('ticket A code fails for B', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp })
    const p = dec(k).split('.')
    expect(await verifyTicketLink(SECRET, enc(`${p[0]}.${T_B}.${p[2]}.${p[3]}`), NOW)).toBeNull()
  })

  test('user segment swap fails', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp })
    const p = dec(k).split('.')
    expect(await verifyTicketLink(SECRET, enc(`${p[0]}.${p[1]}.${U_2}.${p[3]}`), NOW)).toBeNull()
    // swapping ticket and user segments fails too
    expect(await verifyTicketLink(SECRET, enc(`${p[0]}.${p[2]}.${p[1]}.${p[3]}`), NOW)).toBeNull()
  })

  test('malformed input is null, never a throw', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp })
    const p = dec(k).split('.')
    const mac = p[3] as string
    const bad = [
      '',
      'x',
      '!!!!',
      `${k}=`,
      `${k}*`,
      'A'.repeat(513),
      enc('a'.repeat(400)),
      enc(`${p[0]}.${p[1]}.${p[2]}`), // 3 segments
      enc(`${p[0]}.${p[1]}.${p[2]}.${mac}.x`), // 5 segments
      enc(`.${p[1]}.${p[2]}.${mac}`), // empty exp
      enc(`ZZ.${p[1]}.${p[2]}.${mac}`), // not lower-case base36
      enc(`-1.${p[1]}.${p[2]}.${mac}`),
      enc(`1e9.${p[1]}.${p[2]}.${mac}`),
      enc(`${'z'.repeat(20)}.${p[1]}.${p[2]}.${mac}`), // beyond a safe integer
      enc(`${p[0]}..${p[2]}.${mac}`), // empty ticket id
      enc(`${p[0]}.${p[1]}.${p[2]}.${mac}=`), // padded MAC
      enc(`${p[0]}.${p[1]}.${p[2]}.${mac.slice(0, -1)}`), // short MAC
      enc(`${p[0]}.${p[1]}.${p[2]}.${mac}AA`), // long MAC
      enc(`${p[0]}.${p[1]}.${p[2]}.${'+'.repeat(22)}`), // non-base64url MAC
      enc(`${p[0]}.${p[1]} .${p[2]}.${mac}`), // id with a space
      b64u(new Uint8Array([0xff, 0xfe, 0x2e, 0x2e, 0x2e])), // not UTF-8
    ]
    for (const s of bad) {
      await expect(verifyTicketLink(SECRET, s, NOW)).resolves.toBeNull()
    }
    // non-string at runtime (e.g. untyped JSON) is null too
    await expect(verifyTicketLink(SECRET, 42 as unknown as string, NOW)).resolves.toBeNull()
  })

  test('signing rejects ids that would break the segment layout', async () => {
    await expect(signTicketLink(SECRET, { ticketId: 'a.b', userId: U_1, exp })).rejects.toThrow()
    await expect(signTicketLink(SECRET, { ticketId: T_A, userId: '', exp })).rejects.toThrow()
    await expect(signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp: -1 })).rejects.toThrow()
    await expect(signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp: 1.5 })).rejects.toThrow()
  })
})

describe('unsubscribe tokens', () => {
  test('round trip for every pref; tokens do not expire', async () => {
    expect([...UNSUBSCRIBE_PREFS].sort()).toEqual(['assigned', 'newTicket', 'replies', 'userReply'])
    for (const pref of UNSUBSCRIBE_PREFS) {
      const t = await signUnsubscribe(SECRET, U_1, pref)
      expect(t).toMatch(/^[A-Za-z0-9_-]+$/)
      expect(await verifyUnsubscribe(SECRET, t)).toEqual({ userId: U_1, pref })
      // documented layout: base64url("{userId}.{pref}.{mac32 base64url}")
      expect(dec(t)).toBe(`${U_1}.${pref}.${await macWith('unsubscribe', `${U_1}.${pref}`)}`)
    }
  })

  test('tampered unsubscribe token rejected', async () => {
    const t = await signUnsubscribe(SECRET, U_1, 'replies')
    const p = dec(t).split('.')
    expect(await verifyUnsubscribe(SECRET, enc(`${U_2}.${p[1]}.${p[2]}`))).toBeNull()
    expect(await verifyUnsubscribe(SECRET, enc(`${p[0]}.newTicket.${p[2]}`))).toBeNull()
    expect(await verifyUnsubscribe(SECRET, enc(`${p[0]}.bogus.${p[2]}`))).toBeNull()
    expect(await verifyUnsubscribe(OTHER, t)).toBeNull()
    const mac = p[2] as string
    for (const s of [
      '',
      'A'.repeat(513),
      `${t}*`,
      enc(`${p[0]}.${p[1]}`),
      enc(`${p[0]}.${p[1]}.${mac}.x`),
      enc(`${p[0]}.${p[1]}.${mac.slice(0, 22)}`), // truncated (link-sized) MAC
      enc(`${p[0]}.${p[1]}.${mac}=`),
      enc(`${p[0]}.__proto__.${mac}`),
      enc(`${p[0]}.toString.${mac}`),
    ]) {
      await expect(verifyUnsubscribe(SECRET, s)).resolves.toBeNull()
    }
    await expect(verifyUnsubscribe(SECRET, null as unknown as string)).resolves.toBeNull()
  })

  test('signing rejects an unknown pref or an id with a dot', async () => {
    await expect(signUnsubscribe(SECRET, U_1, 'bogus' as 'replies')).rejects.toThrow()
    await expect(signUnsubscribe(SECRET, 'a.b', 'replies')).rejects.toThrow()
  })
})

describe('strict decoding', () => {
  test('a BOM-prefixed token is not the canonical token', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp: NOW + LINK_TTL_MS })
    const t = await signUnsubscribe(SECRET, U_1, 'replies')
    expect(await verifyTicketLink(SECRET, enc(`\uFEFF${dec(k)}`), NOW)).toBeNull()
    expect(await verifyUnsubscribe(SECRET, enc(`\uFEFF${dec(t)}`))).toBeNull()
  })
})

describe('key separation', () => {
  test('a link code is not an unsubscribe token, and the reverse', async () => {
    const k = await signTicketLink(SECRET, { ticketId: T_A, userId: U_1, exp: NOW + LINK_TTL_MS })
    const t = await signUnsubscribe(SECRET, U_1, 'replies')
    expect(await verifyUnsubscribe(SECRET, k)).toBeNull()
    expect(await verifyTicketLink(SECRET, t, NOW)).toBeNull()
  })

  test('a well-formed token MACed with the other purpose key is rejected', async () => {
    // Same layout, wrong HKDF info: only the derived key differs.
    const crossUnsub = enc(`${U_1}.replies.${await macWith('ticket-link', `${U_1}.replies`)}`)
    expect(await verifyUnsubscribe(SECRET, crossUnsub)).toBeNull()
    const okUnsub = enc(`${U_1}.replies.${await macWith('unsubscribe', `${U_1}.replies`)}`)
    expect(await verifyUnsubscribe(SECRET, okUnsub)).toEqual({ userId: U_1, pref: 'replies' })

    const head = `${(NOW + 1000).toString(36)}.${T_A}.${U_1}`
    const crossLink = enc(`${head}.${await macWith('unsubscribe', head, 16)}`)
    expect(await verifyTicketLink(SECRET, crossLink, NOW)).toBeNull()
    const okLink = enc(`${head}.${await macWith('ticket-link', head, 16)}`)
    expect(await verifyTicketLink(SECRET, okLink, NOW)).toEqual({ ticketId: T_A, userId: U_1 })
  })
})
