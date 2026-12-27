-- otto/mamoru#617 (spec 019 ST-10): the owners who answered the strategies notice with "Keep my pools".
-- Additive only. It is not a choice and the operator never reads it: it only takes the notice away, on every device.
-- Apply before the Worker that reads it.
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/XXXX_account_strategy_kept.sql
CREATE TABLE IF NOT EXISTS account_strategy_kept (
  account_key TEXT NOT NULL CHECK (account_key = lower(account_key) AND account_key <> ''),
  env TEXT NOT NULL CHECK (env IN ('prod', 'beta')),
  kept_at TEXT NOT NULL,
  PRIMARY KEY (account_key, env)
);
