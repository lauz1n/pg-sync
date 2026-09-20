import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import { append, pull, pullBySeq } from '../src/changelog.js'
import * as cursor from '../src/cursor.js'
import { closeAll, newConnection, resetChangelog } from './helpers/db.js'

const ENTITY = 'meter_reading'

const reading = index => ({ meter: `HD-${1000 + index}`, value: 42 + index })

// If nothing is delivered when something should be, the usual cause is another
// session on this cluster sitting in an open transaction and holding the
// watermark down. That is the documented cost of xmin, not a broken test.
const WATERMARK_HINT =
  'if this fails with nothing delivered, check for an unrelated open transaction on this cluster holding pg_snapshot_xmin back'

// The interleaving, isolated. This is the heart of everything.
//
//   late:   BEGIN; INSERT -> LOWER seq, xid assigned FIRST   (stays open)
//   early:  BEGIN; INSERT -> HIGHER seq; COMMIT              (visible FIRST)
//   reader: pulls, and sees only `early`
//   late:   COMMIT                                           (LOWER seq becomes visible NOW)
//
// A sequence is allocated at INSERT. Visibility happens at COMMIT. The two
// orders do not agree, and a cursor built on the sequence walks straight past
// the gap without raising anything.
async function scenario(fn) {
  const late = await newConnection()
  const early = await newConnection()
  const reader = await newConnection()
  await resetChangelog(reader)

  const lateId = randomUUID()
  const earlyId = randomUUID()

  try {
    await late.query('begin')
    await append(late, { entity: ENTITY, entityId: lateId, op: 'insert', payload: reading(0) })

    await early.query('begin')
    await append(early, { entity: ENTITY, entityId: earlyId, op: 'insert', payload: reading(1) })
    await early.query('commit')

    await fn({ reader, lateId, earlyId, commitLate: () => late.query('commit') })
  } finally {
    await closeAll(late, early, reader)
  }
}

test('seq cursor drops the row from the long-running transaction', async () => {
  await scenario(async ({ reader, lateId, earlyId, commitLate }) => {
    const first = await pullBySeq(reader)
    assert.deepEqual(
      first.map(row => row.entity_id),
      [earlyId],
      'only the committed row is visible yet'
    )

    // The cursor advances past the sequence the late transaction already holds.
    const afterSeq = first.at(-1).seq

    await commitLate()

    const second = await pullBySeq(reader, { afterSeq })
    const delivered = [...first, ...second].map(row => row.entity_id)

    assert.ok(
      !delivered.includes(lateId),
      'the late row was skipped and can never be delivered again — this is the bug'
    )
  })
})

test('(xid, seq) cursor with the xmin watermark loses nothing', async () => {
  await scenario(async ({ reader, lateId, earlyId, commitLate }) => {
    // The late transaction is still open, so it holds the watermark down and
    // nothing at all is delivered. The reader waits; it does not lose.
    const first = await pull(reader)
    assert.deepEqual(first, [], 'nothing is delivered while the late transaction is still open')

    await commitLate()

    const second = await pull(reader)
    assert.deepEqual(
      second.map(row => row.entity_id),
      [lateId, earlyId],
      `ordered by xid: the late transaction was assigned its xid first — ${WATERMARK_HINT}`
    )
  })
})

test('paging with a limit neither skips nor replays across transaction boundaries', async () => {
  const writer = await newConnection()
  const reader = await newConnection()
  await resetChangelog(reader)

  const expected = []

  try {
    // Two transactions of uneven size, so no page boundary lines up with a
    // transaction boundary. Every row in one transaction shares its xid, so
    // paging through the middle of one is what exercises the seq tiebreaker.
    for (const count of [5, 4]) {
      await writer.query('begin')
      for (let i = 0; i < count; i++) {
        const entityId = randomUUID()
        expected.push(entityId)
        await append(writer, { entity: ENTITY, entityId, op: 'insert', payload: reading(i) })
      }
      await writer.query('commit')
    }

    const delivered = []
    let position = cursor.ZERO

    for (let page = 0; page < 20; page++) {
      const rows = await pull(reader, { cursor: position, limit: 2 })
      if (rows.length === 0) break
      delivered.push(...rows.map(row => row.entity_id))

      // Round-trip through the wire format a client would persist.
      position = cursor.decode(cursor.encode(cursor.advance(position, rows)))
    }

    assert.deepEqual(delivered, expected, `every row exactly once, in order — ${WATERMARK_HINT}`)
  } finally {
    await closeAll(writer, reader)
  }
})
