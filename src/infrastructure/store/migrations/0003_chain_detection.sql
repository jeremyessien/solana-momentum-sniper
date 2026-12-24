-- migrate: foreign_keys=off
-- Launches now come from the chain, which knows a coin by its curve, not its mint. SQLite can't
-- relax NOT NULL in place, so the table is rebuilt; the runner checks every foreign key before commit.

CREATE TABLE launches_v3 (
  id                 INTEGER PRIMARY KEY,
  curve_address      TEXT    UNIQUE,
  mint               TEXT    UNIQUE,
  internal_id        TEXT    NOT NULL,
  creator_wallet     TEXT    NOT NULL,
  detected_at_ms     INTEGER NOT NULL,
  session_id         INTEGER NOT NULL REFERENCES sessions (id),
  detection          TEXT    NOT NULL CHECK (detection IN ('pumpportal', 'created', 'late')),
  creation_slot      INTEGER,
  curve_class        TEXT CHECK (curve_class IN ('standard', 'mayhem', 'non_sol_quote')),
  quote_mint         TEXT,
  ended_at_ms        INTEGER,
  end_reason         TEXT CHECK (end_reason IN
                       ('window_elapsed', 'migrated', 'subscribe_failed', 'at_capacity', 'stopped')),
  snapshots_emitted  INTEGER,
  decode_failures    INTEGER,
  -- PumpPortal rows only learned their curve from its first snapshot; chain rows start from it.
  CHECK (detection = 'pumpportal' OR curve_address IS NOT NULL),
  CHECK (detection = 'pumpportal' OR creation_slot IS NOT NULL),
  CHECK (detection <> 'pumpportal' OR mint IS NOT NULL)
);

INSERT INTO launches_v3
  (id, curve_address, mint, internal_id, creator_wallet, detected_at_ms, session_id, detection,
   curve_class, quote_mint, ended_at_ms, end_reason, snapshots_emitted, decode_failures)
SELECT id, curve_address, mint, internal_id, creator_wallet, detected_at_ms, session_id, 'pumpportal',
       curve_class, quote_mint, ended_at_ms, end_reason, snapshots_emitted, decode_failures
  FROM launches;

DROP TABLE launches;
ALTER TABLE launches_v3 RENAME TO launches;
CREATE INDEX launches_by_detected_at ON launches (detected_at_ms);
