# pg-sync

A change feed for Postgres that keeps other apps up to date. An app asks what
changed since last time and gets every row, even the ones that commit late.

Use it when something keeps its own copy of your data: a mobile app that works
offline, a search index, a cache.

## How to use it

Log each change in the same transaction that makes it:

```js
await client.query("begin");
await client.query("update jobs set status = 'done' where id = $1", [jobId]);
await append(client, {
  entity: "job",
  entityId: jobId,
  op: "update",
  payload: { status: "done" },
});
await client.query("commit");
```

Then ask for everything after the last position. Start from `"0:0"`:

```js
const cursor = decode(position);
const rows = await pull(client, { cursor, limit: 500 });
position = encode(advance(cursor, rows));
```

This is a personal project and it isn't on npm. To try it, copy `src/` and
`db/schema.sql` into yours.

## What goes wrong

Almost every hand-rolled sync engine paginates its changelog on a
`bigserial`. Here is what that costs:

```
conn A:  BEGIN; INSERT -> seq=100, xid=500        (transaction stays open)
conn B:  BEGIN; INSERT -> seq=101, xid=501; COMMIT
reader:  pull WHERE seq > 0   -> sees 101. cursor = 101
conn A:  COMMIT                                   (seq=100 becomes visible NOW)
reader:  pull WHERE seq > 101 -> never sees 100. ROW LOST.
```

The sequence is allocated at `INSERT`. Visibility happens at `COMMIT`. The two
orders do not agree, and the row disappears without an error, a retry, or a log
line. Nobody finds out until a field operator reports that a job they filed is
simply gone.

This repository is that interleaving, reproduced deterministically, plus the
cursor that survives it.

## The test

Both strategies run the same interleaving. One loses a row; the other does not.

```
✔ seq cursor drops the row from the long-running transaction (63.8ms)
✔ (xid, seq) cursor with the xmin watermark loses nothing (38.3ms)
✔ paging with a limit neither skips nor replays across transaction boundaries (38.2ms)
```

No sleeps, no retries, no polling. The interleaving is orchestrated across three
explicit connections — never a pool, which would take the ordering decision away
— so the race is decided rather than hoped for. That is what makes this a
regression test instead of a demo that reproduces when it feels like it.

The first test passes by *proving the loss*: it asserts the row is gone. The
second asserts that same row arrives, on the same interleaving, through the
correct pull. Five more tests run the cursor arithmetic with no database at all.

## The fix

```sql
select seq, xid, entity, entity_id, op, payload
from sync_changelog
where (xid, seq) > ($1::xid8, $2::bigint)
  and xid < pg_snapshot_xmin(pg_current_snapshot())
order by xid, seq
limit $3;
```

`pg_snapshot_xmin(pg_current_snapshot())` is the xid of the oldest transaction
still in flight. Everything below it has already committed or aborted — and an
aborted transaction leaves nothing behind, because its changelog `INSERT` rolled
back with it. So nothing new can ever appear below the watermark. That is the
entire guarantee.

The cursor is the pair `(xid, seq)`, compared lexicographically. `xid` alone is
not enough: every row written by one transaction shares its xid, so a cursor
that tracks only xid cannot resume in the middle of a large transaction without
skipping rows or replaying them. `seq` is the tiebreaker inside a single xid,
which is the one job a `bigserial` is actually good at.

`xid8` rather than `xid`: `xid` is 32 bits and wraps around. `xid8` is 64 bits
and, in practice, never does.

## What it costs

**One long-running transaction holds the watermark down for every reader.**
While transaction A is open, the correct pull delivers _nothing at all_ — not
even rows committed after A started. The reader falls behind; it never goes
wrong.

That is a deliberate trade, not a bug: correctness is bought with latency. A
reporting query that sits open for ten minutes stalls the feed for ten minutes.
Anything that runs long transactions against this database needs to be treated
as a sync concern.

The same property makes the test suite sensitive to its environment. If a test
fails reporting that nothing was delivered, look for an unrelated session
holding a transaction open on the same cluster.

## Running it

Needs Postgres 13+: `pg_current_xact_id()` and `pg_snapshot_xmin()` do not exist
before that, and their 32-bit predecessors wrap around.

```bash
docker compose up -d
npm install
npm run db:migrate
npm test
```

No configuration required. The container publishes on **5433**, not 5432, so it
cannot collide with a Postgres already installed on the host — a collision there
would quietly point the tests at the wrong server, or migrate the schema into it.

To run against an existing server instead, copy `.env.example` to `.env` and set
`DATABASE_URL`; `npm run db:check` reports exactly which server answered. Point
it at a database nothing else is writing to: `npm test` truncates
`sync_changelog`, and an unrelated open transaction holds the watermark down and
fails the suite.

## Layout

```
db/schema.sql        the changelog; carries both cursor columns on purpose
src/cursor.js        pure cursor arithmetic — no I/O, no domain
src/changelog.js     the two pull strategies, and append
test/cursor.test.js  the interleaving, plus paging across transactions
test/cursor-unit.test.js  the cursor module, no database
```

Two boundaries hold everywhere, and everything else is negotiable:

1. **`src/cursor.js` does no I/O.** No `pg`, no network. It takes state and
   returns state. `test/cursor-unit.test.js` runs with no database at all,
   which is what keeps that honest.
2. **`src/cursor.js` knows no domain.** Entities are strings, payloads are
   opaque. Nothing in it has heard of a meter reading.

Get those two right and the same core runs on Node, in a browser, and on a
device. Get them wrong and no directory layout saves you.
