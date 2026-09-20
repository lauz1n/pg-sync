import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as cursor from '../src/cursor.js'

// No database here on purpose: the cursor module has to stay runnable anywhere.

test('compares on xid first, then falls back to seq', () => {
  const a = cursor.create('500', '999')
  const b = cursor.create('501', '1')

  assert.equal(cursor.compare(a, b), -1, 'lower xid wins regardless of seq')
  assert.equal(cursor.compare(b, a), 1)
  assert.equal(cursor.compare(a, cursor.create('500', '1000')), -1, 'same xid falls back to seq')
  assert.equal(cursor.compare(a, cursor.create('500', '999')), 0)
})

test('compares past the range where Number stops being exact', () => {
  const a = cursor.create('9007199254740992', '1')
  const b = cursor.create('9007199254740993', '1')

  assert.equal(Number(a.xid), Number(b.xid), 'Number cannot tell these apart')
  assert.equal(cursor.compare(a, b), -1, 'BigInt can')
})

test('advance takes the maximum, never walks backwards', () => {
  const start = cursor.create('500', '10')
  const rows = [
    { xid: '500', seq: '11' },
    { xid: '501', seq: '3' },
    { xid: '500', seq: '12' },
  ]

  assert.deepEqual(cursor.advance(start, rows), cursor.create('501', '3'))
  assert.deepEqual(cursor.advance(start, []), start, 'an empty page leaves the cursor alone')
  assert.deepEqual(
    cursor.advance(cursor.create('600', '1'), rows),
    cursor.create('600', '1'),
    'stale rows cannot rewind a cursor that is already ahead'
  )
})

test('survives the round trip a client would persist', () => {
  const original = cursor.create('18446744073709551615', '9223372036854775807')
  assert.deepEqual(cursor.decode(cursor.encode(original)), original)
  assert.deepEqual(cursor.decode(cursor.encode(cursor.ZERO)), cursor.ZERO)
})

test('rejects a malformed cursor instead of silently starting over', () => {
  for (const bad of ['', '500', '500:', ':1', '500:1:2', '-1:2', 'abc:1']) {
    assert.throws(() => cursor.decode(bad), TypeError, `should reject ${JSON.stringify(bad)}`)
  }
})
