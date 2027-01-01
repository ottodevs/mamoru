-- otto/mamoru#613 (spec 018 T2, RC-09): sign-in with a second passkey, and sessions that end when a signer is removed.
-- Additive only; nothing reads or raises these until the /ops flag second_passkey_live is on, and until this file is
-- applied that flag reads as off. Apply before the flag is turned on:
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/0055_session_epoch_and_second_passkey_signin.sql
--
-- Before the flag is turned on, no credential id may be named twice: such a passkey would sign in to neither account. This
-- lists every one that is (read only, works before this file is applied; expected: no rows):
--
-- SELECT credential_id, COUNT(*) AS named, group_concat(what || ' ' || account_key, ', ') AS by_whom FROM (
--   SELECT passkey_credential_id AS credential_id, 'account' AS what, account_key FROM accounts WHERE remote_json IS NULL
--   UNION ALL SELECT passkey_credential_id, 'sign-up', account_key FROM onboarding_pending
--   UNION ALL SELECT credential_id, 'second passkey', account_key FROM second_passkeys
--   UNION ALL SELECT credential_id, 'recovery', account_key FROM guardian_recovery_challenges WHERE new_owner IS NOT NULL
-- ) GROUP BY credential_id HAVING COUNT(*) > 1;
--
-- The number a session cookie must reach. Raised when a signer of the account is removed: every session opened before
-- carries a lower one and is refused. A number, not a time: two events of the same second still have an order.
ALTER TABLE accounts ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 0;
-- The owners of the home Safe that epoch was issued under: a JSON list, lowercase; NULL, the ones the Safe was
-- created with (owners_json). An owner of this set that two providers no longer show has gone, however it was removed:
-- the epoch goes up and the new set is kept, in one statement that holds only while the set is still the one compared.
ALTER TABLE accounts ADD COLUMN session_owners TEXT;

-- Each credential has its own signature counter, last sign-in and copy flags (WebAuthn BE and BS, 1/0, NULL until seen),
-- as the creation passkey has them on accounts and a recovery's passkey on guardian_recovery_challenges.
ALTER TABLE second_passkeys ADD COLUMN sign_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE second_passkeys ADD COLUMN verified_at TEXT;
ALTER TABLE second_passkeys ADD COLUMN backup_eligible INTEGER;
ALTER TABLE second_passkeys ADD COLUMN backed_up INTEGER;

-- Sign-in looks a passkey up by its credential id. Not unique: an id two accounts name signs in to neither.
CREATE INDEX IF NOT EXISTS second_passkeys_credential ON second_passkeys (credential_id);
