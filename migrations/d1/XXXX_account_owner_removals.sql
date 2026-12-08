-- otto/mamoru#594: the owner removal an account is making, one at a time. Additive only.
--
-- Written by the app when the passkey's removal of an owner on the Base home is prepared ('named': the operator sends
-- only the removal of the owner named here), and set to 'done' once the Worker's own read of the home Safe shows the
-- owners without it (then account_owner_sets and second_passkeys follow). The account's Safes on other networks are then
-- brought to the same set by the same removal (backup_follow_holds, as for an add); the Worker relays a removal there only
-- for the owner of a 'done' row. One row per account: a new removal replaces it once the last one is settled.
-- Apply before the Worker that writes it:
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/XXXX_account_owner_removals.sql
CREATE TABLE IF NOT EXISTS account_owner_removals (
  account_key TEXT PRIMARY KEY,        -- the Base account
  owner TEXT NOT NULL,                 -- the owner removed, checksummed
  owners_before TEXT NOT NULL,         -- JSON array: the home's owners when it was named, getOwners order
  state TEXT NOT NULL CHECK (state IN ('named', 'done')),
  home_tx TEXT,                        -- transaction hash of the removal on the home, when known
  named_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (length(owner) = 42)
);
