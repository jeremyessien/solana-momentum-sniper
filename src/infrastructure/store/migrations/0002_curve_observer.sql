CREATE TABLE sessions (
  id                 INTEGER PRIMARY KEY,
  started_at_ms      INTEGER NOT NULL,
  ended_at_ms        INTEGER,
  end_reason         TEXT,
  snapshots_written  INTEGER,
  snapshots_dropped  INTEGER,
  snapshots_refused  INTEGER
);

CREATE TABLE launches (
  id                 INTEGER PRIMARY KEY,
  mint               TEXT    NOT NULL UNIQUE,
  internal_id        TEXT    NOT NULL,
  creator_wallet     TEXT    NOT NULL,
  detected_at_ms     INTEGER NOT NULL,
  session_id         INTEGER NOT NULL REFERENCES sessions (id),
  curve_address      TEXT,
  curve_class        TEXT CHECK (curve_class IN ('standard', 'mayhem', 'non_sol_quote')),
  quote_mint         TEXT,
  ended_at_ms        INTEGER,
  end_reason         TEXT CHECK (end_reason IN
                       ('window_elapsed', 'migrated', 'subscribe_failed', 'at_capacity', 'stopped')),
  snapshots_emitted  INTEGER,
  decode_failures    INTEGER
);

CREATE INDEX launches_by_detected_at ON launches (detected_at_ms);

CREATE TABLE curve_snapshots (
  id                      INTEGER PRIMARY KEY,
  launch_id               INTEGER NOT NULL REFERENCES launches (id),
  slot                    INTEGER NOT NULL,
  observed_at_ms          INTEGER NOT NULL,
  source                  TEXT    NOT NULL CHECK (source IN ('notification', 'initial_read', 'backfill')),
  virtual_token_reserves  INTEGER NOT NULL,
  virtual_quote_reserves  INTEGER NOT NULL,
  real_token_reserves     INTEGER NOT NULL,
  real_quote_reserves     INTEGER NOT NULL,
  token_total_supply      INTEGER NOT NULL,
  complete                INTEGER NOT NULL CHECK (complete IN (0, 1)),
  UNIQUE (launch_id, slot)
);

CREATE TABLE pump_migrations (
  id              INTEGER PRIMARY KEY,
  mint            TEXT    NOT NULL,
  signature       TEXT    NOT NULL,
  reported_at_ms  INTEGER NOT NULL,
  UNIQUE (mint, signature)
);

CREATE TABLE feed_gaps (
  id              INTEGER PRIMARY KEY,
  session_id      INTEGER NOT NULL REFERENCES sessions (id),
  feed            TEXT    NOT NULL CHECK (feed IN ('helius', 'pumpportal')),
  dropped_at_ms   INTEGER NOT NULL,
  restored_at_ms  INTEGER
);
