-- What the node's simulation of a fill moved, and for which wallet. One row for each simulated
-- fill, and none for a fill recorded from a quote alone.

CREATE TABLE swap_fill_simulations (
  order_id           TEXT    PRIMARY KEY REFERENCES swap_fills (order_id),
  -- The public address the swap was simulated for.
  wallet             TEXT    NOT NULL CHECK (length(wallet) BETWEEN 32 AND 44),
  -- In the smallest unit of the token sold. Nothing refuses a swap that leaves the wallet with more
  -- of that token, so the figure may be below zero.
  input_spent        INTEGER NOT NULL,
  output_received    INTEGER NOT NULL CHECK (output_received > 0),
  fee_lamports       INTEGER NOT NULL CHECK (fee_lamports > 0),
  rent_lamports      INTEGER NOT NULL CHECK (rent_lamports >= 0),
  units_consumed     INTEGER NOT NULL CHECK (units_consumed >= 0),
  simulated_at_slot  INTEGER NOT NULL CHECK (simulated_at_slot >= 0)
) STRICT;
