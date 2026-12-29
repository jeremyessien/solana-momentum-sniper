-- Orders the executor has filled, keyed by the sender's id so the same order is never filled twice.
-- mode is 'paper' only: a later migration has to widen it on purpose before a real fill can be stored.

-- Marks the file as an orders database (0x4D534F44, "MSOD"), so a run pointed at an empty file or at
-- some other database refuses it instead of adding these tables to it.
PRAGMA application_id = 1297305412;

CREATE TABLE swap_orders (
  id                     TEXT    PRIMARY KEY,
  input_mint             TEXT    NOT NULL,
  output_mint            TEXT    NOT NULL,
  input_amount           INTEGER NOT NULL CHECK (input_amount > 0),
  minimum_output_amount  INTEGER NOT NULL CHECK (minimum_output_amount > 0),
  maximum_output_amount  INTEGER NOT NULL CHECK (maximum_output_amount >= minimum_output_amount),
  max_slippage_bps       INTEGER NOT NULL,
  mode                   TEXT    NOT NULL CHECK (mode IN ('paper')),
  recorded_at_ms         INTEGER NOT NULL
) STRICT;

CREATE TABLE swap_fills (
  order_id                  TEXT    PRIMARY KEY REFERENCES swap_orders (id),
  mode                      TEXT    NOT NULL CHECK (mode IN ('paper')),
  quoted_output_amount      INTEGER NOT NULL CHECK (quoted_output_amount > 0),
  worst_case_output_amount  INTEGER NOT NULL CHECK (worst_case_output_amount > 0),
  price_impact_fraction     REAL    NOT NULL,
  route                     TEXT    NOT NULL,
  filled_at_ms              INTEGER NOT NULL
) STRICT;
