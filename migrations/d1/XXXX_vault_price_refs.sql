-- otto/mamoru#577: where the price of a block-less vault sample came from. A sample written without its block (a Worker
-- older than #518) is given the block its state was read at, proven on chain (the Safe's shares at that block are the
-- sample's), and its price at that block is cross-checked by independent sources (other RPC providers, the vault's own
-- Deposit/Withdraw events, Morpho's index for a Morpho vault, the sample's stored value). One row per sample, written
-- once by the Worker's repair pass (vault-price.ts), never by hand.
-- status 'verified': every source agreed within its tolerance; the repair pass measures the sample's interval at `block`.
-- status 'unverified': a source disagreed, the providers disagree on the block, or no single block holds the sample's
-- shares; an alert goes out (alerted_at once delivered) and every interval of that sample stays not counted
-- (fail-closed). Checked again after 24 h; within that day no other run's verified reading replaces it. Nothing is
-- interpolated.
-- status 'insufficient': no independent source could vouch, or the providers did not answer; asked again after 6 h.
-- sources_json: {readings: [{source, assets, shares, at, diff, tol, ok, independent}], missing: [source]}, diff and tol
-- in parts per 1e12 of the first provider's price.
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
  alerted_at TEXT,
  PRIMARY KEY (chain_id, account_key, vault, t_s)
);
