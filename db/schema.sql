-- The changelog is the only server-side state F0 needs.
--
-- Two cursor columns live here on purpose: `seq` is the naive cursor the test
-- proves broken, `xid` is the one that actually tracks visibility. Keeping both
-- lets the same interleaving run against both strategies.

create table if not exists sync_changelog (
  seq        bigserial primary key,                      -- only here to reproduce the bug
  xid        xid8 not null default pg_current_xact_id(), -- the real cursor
  entity     text  not null,
  entity_id  uuid  not null,
  op         text  not null,
  payload    jsonb,
  created_at timestamptz not null default now()
);

-- Serves the (xid, seq) row comparison and the order by, in one index.
create index if not exists sync_changelog_cursor_idx
  on sync_changelog (xid, seq);
