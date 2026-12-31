-- otto/mamoru#652: whose recovery is one on the Safe on Monad that follows an account's home. That Safe has no row in accounts.
-- Additive only. Apply after 0060_recovery_wait_and_module.sql, before the Worker that reads it:
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/XXXX_recovery_watch_home.sql

-- accounts.account_key of the home, once the Worker worked that Safe's address out from the keys of that row: its owner's Home
-- shows the request from then on. Null in every other row, and while it did not.
ALTER TABLE recovery_requests_by_module ADD COLUMN home_key TEXT;
