let lastMs = 0
let seq = 0

function random12(): number {
  const b = new Uint16Array(1)
  crypto.getRandomValues(b)
  return (b[0] as number) & 0x7ff // leave headroom so the in-ms counter rarely overflows
}

/**
 * UUIDv7 (RFC 9562) with a monotonic 12-bit counter so ids sort in generation order.
 * Always 36 characters; the last 12 hex digits are random. Ticket ids rely on this: the team
 * hand-back (team.ts) builds event ids in SQL from a uuidv7 prefix and `substr(ticket.id, 25, 12)`.
 */
export function uuidv7(): string {
  let ms = Date.now()
  if (ms <= lastMs) {
    ms = lastMs
    seq++
    if (seq > 0xfff) {
      ms++
      seq = random12()
    }
  } else {
    seq = random12()
  }
  lastMs = ms

  const rand = new Uint8Array(8)
  crypto.getRandomValues(rand)
  const b = new Uint8Array(16)
  b[0] = Math.floor(ms / 2 ** 40) & 0xff
  b[1] = Math.floor(ms / 2 ** 32) & 0xff
  b[2] = Math.floor(ms / 2 ** 24) & 0xff
  b[3] = Math.floor(ms / 2 ** 16) & 0xff
  b[4] = Math.floor(ms / 2 ** 8) & 0xff
  b[5] = ms & 0xff
  b[6] = 0x70 | (seq >> 8)
  b[7] = seq & 0xff
  b.set(rand, 8)
  b[8] = ((b[8] as number) & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export function formatTicketNo(n: number): string {
  return `#${String(n).padStart(6, '0')}`
}
