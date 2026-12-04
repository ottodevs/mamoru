-- otto/mamoru#519 ("vs. mix", Revert-style): the exact principal each position took in and gave back, from the operator's
-- receipts (apps/mamoru-operator/src/principal.ts), so the app can hold, for the owner's fresh capital, the token amounts
-- its positions entered with. Additive only; the coordinator numbers it and applies it before the Worker that writes it.
--
-- yield_ledger_principal: one row per move, never rewritten (ON CONFLICT DO NOTHING). dir 'in' = IncreaseLiquidity (a
-- mint when minted = 1, else a top-up), 'out' = DecreaseLiquidity (principal freed). Amounts are raw token units of the
-- pool's token0/token1 (registry), decimal strings. event_id = '<txHash>:<logIndex>'.
CREATE TABLE yield_ledger_principal (
  chain_id INTEGER NOT NULL,
  account_key TEXT NOT NULL,
  event_id TEXT NOT NULL,
  t_s INTEGER NOT NULL,
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  token_id TEXT NOT NULL,
  pool TEXT NOT NULL,
  dir TEXT NOT NULL CHECK (dir IN ('in', 'out')),
  minted INTEGER NOT NULL CHECK (minted IN (0, 1)),
  amount0 TEXT NOT NULL,
  amount1 TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chain_id, account_key, event_id)
) WITHOUT ROWID;
CREATE INDEX yield_ledger_principal_t ON yield_ledger_principal (chain_id, account_key, block, log_index);

-- The operator's word on those moves, replaced on every pull: complete = 1 when no op of the account still waits for its
-- reading or is on its way, so the rows are the whole story of the ops the operator holds.
CREATE TABLE yield_ledger_principal_cover (
  chain_id INTEGER NOT NULL,
  account_key TEXT NOT NULL,
  complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chain_id, account_key)
) WITHOUT ROWID;

-- What a position's entry baseline is: 'observed' (the amounts the operator first saw, possibly mid-life: positions opened
-- before the operator held their op) until a recorded mint of that token id makes it 'entry'. The reader never treats an
-- observed baseline as an entry.
ALTER TABLE yield_ledger_position_entry ADD COLUMN baseline TEXT NOT NULL DEFAULT 'observed' CHECK (baseline IN ('observed', 'entry'));
