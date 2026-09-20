// The I/O side: everything that talks to Postgres.
//
// Entities are strings and payloads are opaque. This module never learns what
// an inspection or a reading is.

import { ZERO } from './cursor.js'

export async function append(client, { entity, entityId, op, payload = null }) {
  const { rows } = await client.query(
    `insert into sync_changelog (entity, entity_id, op, payload)
     values ($1, $2, $3, $4::jsonb)
     returning seq, xid`,
    [entity, entityId, op, payload === null ? null : JSON.stringify(payload)]
  )
  return rows[0]
}

// The naive pull, kept because the test needs something to break.
// It paginates on the bigserial, which is allocated at INSERT time while
// visibility only happens at COMMIT time. Those two orders do not agree.
export async function pullBySeq(client, { afterSeq = '0', limit = 1000 } = {}) {
  const { rows } = await client.query(
    `select seq, xid, entity, entity_id, op, payload
     from sync_changelog
     where seq > $1::bigint
     order by seq
     limit $2`,
    [afterSeq, limit]
  )
  return rows
}

// The correct pull.
//
// pg_snapshot_xmin(pg_current_snapshot()) is the xid of the oldest transaction
// still in flight. Everything below it has already committed or aborted, and an
// aborted transaction leaves no row behind — its changelog INSERT rolled back
// with it. So nothing new can ever appear below the watermark, which is the
// whole guarantee: the reader may be behind, but it is never wrong.
//
// The price is real and deliberate: one long-running transaction holds the
// watermark down for every reader. Correctness is bought with latency.
//
// pg_current_snapshot() is used rather than pg_current_xact_id() because the
// latter assigns a real xid to the caller, which would turn this read-only
// pull into a writing transaction that itself holds the watermark back.
export async function pull(client, { cursor = ZERO, limit = 1000 } = {}) {
  const { rows } = await client.query(
    `select seq, xid, entity, entity_id, op, payload
     from sync_changelog
     where (xid, seq) > ($1::xid8, $2::bigint)
       and xid < pg_snapshot_xmin(pg_current_snapshot())
     order by xid, seq
     limit $3`,
    [cursor.xid, cursor.seq, limit]
  )
  return rows
}
