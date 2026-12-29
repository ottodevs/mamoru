-- otto/mamoru#613, otto/mamoru#615: a recovery's wait is its module's, and an account can have one of several.
-- Additive only. Apply before the Worker that reads it:
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/XXXX_recovery_wait_and_module.sql

-- The wait, in seconds, that the text of this challenge says: read from the code of the module the account had on. Null in
-- the rows from before it.
ALTER TABLE guardian_recovery_challenges ADD COLUMN wait_seconds INTEGER;
