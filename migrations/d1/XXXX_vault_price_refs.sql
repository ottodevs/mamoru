-- otto/mamoru#577: where the price of a block-less vault sample came from. A sample written without its block (a Worker
-- older than #518) is given the block its state was read at, proven on chain (the Safe's shares at that block are the
-- sample's), and its price at that block is cross-checked by independent sources (other RPC providers, the vault's own
-- Deposit/Withdraw events, Morpho's index for a Morpho vault, the sample's stored value). One row per sample, written
-- once by the Worker's repair pass (vault-price.ts), never by hand.
-- status 'verified': every source agreed within its tolerance; the repair pass measures the sample's interval at `block`.
-- status 'unverified': a source disagreed, or no block holds the sample's shares; an alert went out and the interval
-- stays not counted until someone checks it (fail-closed). Nothing is interpolated.
-- status 'insufficient': the chain answered but no independent source could vouch for the price; asked again after 6 h
-- (the only status a later attempt replaces).
-- sources_json: [{source, assets, shares, at, diff, tol, ok, independent}], diff and tol in parts per 1e12 of the first provider's price.
CREATE TABLE IF NOT EXISTS yield_ledger_vault_price_refs (
  chain_id INTEGER NOT NULL,
  account_key TEXT NOT NULL,
  vault TEXT NOT NULL,
  t_s INTEGER NOT NULL,
  block INTEGER,
  method TEXT CHECK (method IN ('block-at-time', 'block-before-flow')),
  status TEXT NOT NULL CHECK (status IN ('verified', 'unverified', 'insufficient')),
  price_assets TEXT,
  price_shares TEXT,
  sources_json TEXT NOT NULL,
  reason TEXT,
  resolved_at TEXT NOT NULL,
  PRIMARY KEY (chain_id, account_key, vault, t_s)
);
