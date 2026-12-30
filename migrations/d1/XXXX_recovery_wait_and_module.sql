-- otto/mamoru#613, otto/mamoru#615: a recovery's wait is its module's, and an account can have one of several.
-- Additive only. Apply before the Worker that reads it:
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/XXXX_recovery_wait_and_module.sql

-- The wait, in seconds, that the text of this challenge says: read from the code of the module the account had on. Null in
-- the rows from before it.
ALTER TABLE guardian_recovery_challenges ADD COLUMN wait_seconds INTEGER;

-- The recovery requests of 0048 with the module each one waits on, in its key: two on one Safe, each on its own module, can end
-- in the same second. It takes the place of recovery_requests, which stays as it was and nobody writes any more. What it held is
-- copied as of the 7-day module, the only one an operator reported until now. A request that the old Worker files after this is
-- filed here too by the new one, which takes over the card that was sent for it.
CREATE TABLE IF NOT EXISTS recovery_requests_by_module (
  chain_id INTEGER NOT NULL,
  safe TEXT NOT NULL,                  -- lowercase
  module TEXT NOT NULL,                -- lowercase: the recovery module it waits on
  execute_after INTEGER NOT NULL,      -- unix seconds, from the module: anyone can finalize from then on
  account_key TEXT NOT NULL,           -- the operator's account (accounts.account_key of that chain's row)
  started_at INTEGER NOT NULL,         -- unix seconds: execute_after less the module's wait, or when it was first seen
  new_owners TEXT NOT NULL,            -- JSON array of lowercase addresses
  ours INTEGER NOT NULL DEFAULT 0,     -- 1 when Mamoru relayed it (the recovery file through the app)
  status TEXT NOT NULL CHECK (status IN ('pending', 'cancelled', 'finalized', 'dropped')), -- dropped: a reorganization took the block it was seen in
  first_seen_at TEXT NOT NULL,         -- ISO, the operator's first read of it
  ended_at TEXT,                       -- ISO, the operator's read that saw it end
  ended_final INTEGER NOT NULL DEFAULT 0, -- 1 once the block of that end is final: before it, a later read that shows it waiting opens the row again
  updated_at TEXT NOT NULL,            -- ISO, the Worker's last write
  checked_at TEXT,                     -- ISO, the operator's last successful read that still showed it pending
  cancel_claimed_at TEXT,              -- ISO, the owner's cancel answered done: hidden from Home until a later read shows it pending
  alert_state TEXT,                    -- the status the delivered card shows; NULL while none was delivered
  alert_post_id TEXT,
  alert_inflight TEXT,                 -- ISO claim of a send in progress (prod and beta share D1 and both run the cron)
  PRIMARY KEY (chain_id, safe, module, execute_after)
);
CREATE INDEX IF NOT EXISTS recovery_requests_by_module_account ON recovery_requests_by_module(account_key, status);
CREATE INDEX IF NOT EXISTS recovery_requests_by_module_pending ON recovery_requests_by_module(status) WHERE status = 'pending';
INSERT OR IGNORE INTO recovery_requests_by_module
  (chain_id, safe, module, execute_after, account_key, started_at, new_owners, ours, status, first_seen_at, ended_at, updated_at, checked_at, cancel_claimed_at, alert_state, alert_post_id, alert_inflight)
SELECT chain_id, safe, '0x088f6cfd8bb1ddb1bb069ccb3fc1a98927d233f2', execute_after, account_key, started_at, new_owners, ours, status, first_seen_at, ended_at, updated_at, checked_at, cancel_claimed_at, alert_state, alert_post_id, alert_inflight
FROM recovery_requests;
