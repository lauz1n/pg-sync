// Pure cursor arithmetic. No I/O, no domain.
//
// A cursor is the pair (xid, seq), compared lexicographically. `xid` alone is
// not enough: every row written by one transaction shares its xid, so a cursor
// that only tracks xid cannot resume in the middle of a large transaction
// without either skipping rows or replaying them. `seq` is the tiebreaker
// inside a single xid, which is the one thing a bigserial is actually good for.
//
// Both halves are carried as strings. Postgres hands back bigint and xid8 as
// strings, and they are compared as BigInt rather than Number because past
// 2^53 a Number silently stops being able to tell two cursors apart.

export const ZERO = Object.freeze({ xid: '0', seq: '0' })

export function create(xid, seq) {
  return Object.freeze({ xid: String(xid), seq: String(seq) })
}

export function compare(a, b) {
  const xid = cmpBigInt(a.xid, b.xid)
  return xid !== 0 ? xid : cmpBigInt(a.seq, b.seq)
}

// Rows arrive ordered, so the last one is the new cursor. Taking the max
// anyway means a caller that concatenates or reorders pages cannot walk the
// cursor backwards and replay everything.
export function advance(cursor, rows) {
  let next = cursor
  for (const row of rows) {
    const candidate = create(row.xid, row.seq)
    if (compare(candidate, next) > 0) next = candidate
  }
  return next
}

// For a client that has to persist the cursor: one opaque string, so callers
// never get to invent their own encoding and drift.
export function encode(cursor) {
  return `${cursor.xid}:${cursor.seq}`
}

export function decode(text) {
  const match = /^(\d+):(\d+)$/.exec(text)
  if (!match) throw new TypeError(`malformed cursor: ${text}`)
  return create(match[1], match[2])
}

function cmpBigInt(a, b) {
  const left = BigInt(a)
  const right = BigInt(b)
  if (left < right) return -1
  return left > right ? 1 : 0
}
