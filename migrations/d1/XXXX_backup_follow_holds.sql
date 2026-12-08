-- otto/mamoru#508: one hold per account and per other Safe of the account (Monad design C: 143, Ethereum: 1) while the
-- Worker has relayed (or prepared) the add of a backup owner there. It stores the follower Safe's nonce the add was
-- prepared at. While a hold is active, no new owner is added on Base and no other add is prepared there. It is released
-- only when the Worker's own read shows that Safe's nonce past `safe_nonce`: the approval can never run again.
-- 'released' rows stay, so the Worker keeps knowing a Safe of the account exists there. Additive only.
CREATE TABLE backup_follow_holds (
  account_key TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  safe_nonce TEXT NOT NULL,
  backup TEXT NOT NULL,
  prepare_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('prepared', 'sent', 'released')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_key, chain_id)
);
