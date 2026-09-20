# pg-sync

A change-feed cursor for Postgres that does not lose rows.

## The bug this exists to prevent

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

Both tests run the exact same interleaving. One strategy loses a row; the other
does not.

```
✔ seq cursor drops the row from the long-running transaction
✔ (xid, seq) cursor with the xmin watermark loses nothing
✔ paging with a limit neither skips nor replays across transaction boundaries
```

The first test passes by *proving the loss* — it asserts the row is gone. That
assertion is not vacuous: run the same interleaving through the correct `pull()`
and it fails, because the late row is delivered after all.

Substituting one call for the other is not a one-line edit, though. The correct
pull returns *nothing at all* while the late transaction is still open, so the
reader has to advance its cursor the way a real client would rather than assume
the first page is non-empty. That difference is the whole point, and the second
test is what pins it down.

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
While transaction A is open, the correct pull delivers *nothing at all* — not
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

Needs Postgres 13+. `pg_current_xact_id()` and `pg_snapshot_xmin()` do not exist
before that, and their 32-bit predecessors wrap around.

```bash
docker compose up -d
npm install
npm run db:migrate
npm test
```

That path needs no configuration. The container publishes on **5433**, not
5432, so it cannot collide with a Postgres already installed on the host — a
collision there would quietly point the tests at the wrong server, or migrate
the schema into it.

Against an existing server instead, copy `.env.example` to `.env` and point
`DATABASE_URL` at it. Node reads the file natively, so there is no dotenv
dependency and no flag to remember:

```bash
cp .env.example .env   # then edit it
npm run db:check       # confirms the server is reachable and new enough
```

An exported `DATABASE_URL=... npm test` still wins over the file, for one-offs.

Use a database nothing else is writing to. `npm test` truncates
`sync_changelog`, and an unrelated open transaction will hold the watermark
down and fail the suite.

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

## What is here today

Phase 0 only: the cursor, and the proof that it is the right one.

Not here yet: the client, the push path, conflict resolution, attachments,
partial replication. The interesting one is conflict resolution — per-record
last-write-wins destroys concurrent edits to different fields, per-field
last-write-wins still breaks counters (`2 + 1 = 2`), and only operation-based
merge gets `incr +2` and `incr +1` to add up.
