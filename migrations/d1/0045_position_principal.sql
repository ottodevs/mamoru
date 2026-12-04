-- otto/mamoru#519 ("vs. mix", Revert-style): the exact principal each position took in and gave back, from the operator's
-- receipts (apps/mamoru-operator/src/principal.ts), so the app can hold, for the owner's fresh capital, the token amounts
-- its positions entered with. Additive only; the coordinator numbers it and applies it before the Worker that writes it.
--
-- yield_ledger_principal: one row per move, never rewritten (ON CONFLICT DO NOTHING). Moves come from finalized history
-- only (the operator's principal scan), so a reorg never leaves a row behind. dir 'in' = IncreaseLiquidity (a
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

-- The operator's word on those moves: complete = 1 when its scan started at the Safe's proven first block, reached the
-- finalized head past every op it holds, and knows every position's pool. Written only when it changes.
CREATE TABLE yield_ledger_principal_cover (
  chain_id INTEGER NOT NULL,
  account_key TEXT NOT NULL,
  complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chain_id, account_key)
) WITHOUT ROWID;

-- Whether a position's mint is in yield_ledger_principal (1) or not yet (0): its entry_amount0/1 stay the operator's
-- observed baseline (what hold_value_usd revalues; possibly mid-life for a position opened before it was observed),
-- never rewritten. "vs. mix" reads the mint's exact amounts from yield_ledger_principal, and only once every position of
-- the owner has mint_recorded = 1.
ALTER TABLE yield_ledger_position_entry ADD COLUMN mint_recorded INTEGER NOT NULL DEFAULT 0 CHECK (mint_recorded IN (0, 1));
