-- otto/mamoru#613 (spec 018 RC-20 to RC-23): a recovery of every Safe of the account, from one challenge.
-- Additive only. Apply before the Worker that reads it:
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/XXXX_recovery_targets.sql

-- When the recovery file was shown for this challenge (ms): the list of Safes is answered once for each. Null: not yet.
ALTER TABLE guardian_recovery_challenges ADD COLUMN asked_at INTEGER;
-- The Safes this recovery covers and those it leaves out, as the operator listed them and as the file then signs them (JSON:
-- { targets: [{ chainId, safe, module, waitSeconds, recoveryNonce }], leftOut: [{ chainId, safe, reason, hasMoney }] }). Null: none
-- was listed, and in the rows of a recovery of one Safe asked for with a prepare.
ALTER TABLE guardian_recovery_challenges ADD COLUMN targets_json TEXT;
