-- otto/mamoru#512: recovery requests on the accounts' Safes (the 7-day SocialRecoveryModule, the recovery file as guardian),
-- as the operators' watch reports them (GET /recoveries on each operator, pulled by the Worker cron). Relayed by Mamoru or
-- started straight on chain by whoever holds the recovery file. One row per request; read by the owner's Home banner
-- (GET /api/accounts/<key>/recovery-requests) and by /ops. The chain is the truth; this is its last known reading.
-- Additive only. Apply before the Worker that writes it (the Worker logs and skips the pull while the table is missing):
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/0048_recovery_requests.sql
CREATE TABLE IF NOT EXISTS recovery_requests (
  chain_id INTEGER NOT NULL,
  safe TEXT NOT NULL,                  -- lowercase
  execute_after INTEGER NOT NULL,      -- unix seconds, from the module: anyone can finalize from then on
  account_key TEXT NOT NULL,           -- the operator's account (accounts.account_key of that chain's row)
  started_at INTEGER NOT NULL,         -- unix seconds: execute_after less the module's 7-day period
  new_owners TEXT NOT NULL,            -- JSON array of lowercase addresses
  ours INTEGER NOT NULL DEFAULT 0,     -- 1 when Mamoru relayed it (the recovery file through the app)
  status TEXT NOT NULL CHECK (status IN ('pending', 'cancelled', 'finalized')),
  first_seen_at TEXT NOT NULL,         -- ISO, the operator's first read of it
  ended_at TEXT,                       -- ISO, the operator's read that saw it end
  updated_at TEXT NOT NULL,            -- ISO, the Worker's last write
  checked_at TEXT,                     -- ISO, the operator's last successful read of the Safe that still showed it pending
  -- The owner's cancel answered done at this time: Home hides the row until a read after it (checked_at later) shows the
  -- request still pending. Advisory only: the status changes only from the operator's watch (the chain).
  cancel_claimed_at TEXT,
  -- The ops-channel alert: one card per request, edited in place when it ends.
  alert_state TEXT,                    -- the status the delivered card shows; NULL while none was delivered
  alert_post_id TEXT,                  -- the chat post of that card, when the chat gave its id
  alert_inflight TEXT,                 -- ISO claim of a send in progress (prod and beta share D1 and both run the cron)
  PRIMARY KEY (chain_id, safe, execute_after)
);
CREATE INDEX IF NOT EXISTS recovery_requests_account ON recovery_requests(account_key, status);
CREATE INDEX IF NOT EXISTS recovery_requests_pending ON recovery_requests(status) WHERE status = 'pending';

-- The watch itself, per chain: when the Worker last got a complete, healthy answer from that operator's watch, and the
-- ops card that says the watch is blind (one card per chain and outage, edited when it sees again).
CREATE TABLE IF NOT EXISTS recovery_watch_health (
  chain_id INTEGER PRIMARY KEY,
  bad_since TEXT,                      -- ISO, first unhealthy run of the current outage; NULL while healthy
  last_reason TEXT,                    -- why the last unhealthy run was (never a URL or secret)
  last_ok_at TEXT,                     -- ISO, last healthy run
  checked_at TEXT NOT NULL,            -- ISO, last run
  alert_state TEXT CHECK (alert_state IN ('blind')),  -- 'blind' once that card was delivered; NULL otherwise
  alert_post_id TEXT,
  alert_inflight TEXT
);
