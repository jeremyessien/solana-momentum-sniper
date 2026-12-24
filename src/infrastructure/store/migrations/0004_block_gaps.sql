-- A stretch where a creation block was wanted but not live: refused by the server, or waiting for
-- its subscription to be confirmed again after the socket reopened. Curves created in that block
-- may have changed without an update reaching us until the block was confirmed and read back.
CREATE TABLE block_gaps (
  id                INTEGER PRIMARY KEY,
  session_id        INTEGER NOT NULL REFERENCES sessions (id),
  block             INTEGER NOT NULL,
  reason            TEXT    NOT NULL CHECK (reason IN ('refused', 'resubscribing')),
  opened_at_ms      INTEGER NOT NULL,
  confirmed_at_ms   INTEGER
);

CREATE INDEX block_gaps_open ON block_gaps (session_id, block) WHERE confirmed_at_ms IS NULL;
