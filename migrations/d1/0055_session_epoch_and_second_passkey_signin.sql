-- otto/mamoru#613 (spec 018 T2, RC-09): sign-in with a second passkey, and sessions that end when a signer is removed.
-- Additive only; nothing reads or raises these until the /ops flag second_passkey_live is on, and until this file is
-- applied that flag reads as off. Apply before the flag is turned on:
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/0055_session_epoch_and_second_passkey_signin.sql
--
-- The number a session cookie must reach. Raised when a signer of the account is removed: every session opened before
-- carries a lower one and is refused. A number, not a time: two events of the same second still have an order.
ALTER TABLE accounts ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 0;

-- Each credential has its own signature counter, last sign-in and copy flags (WebAuthn BE and BS, 1/0, NULL until seen),
-- as the creation passkey has them on accounts and a recovery's passkey on guardian_recovery_challenges.
ALTER TABLE second_passkeys ADD COLUMN sign_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE second_passkeys ADD COLUMN verified_at TEXT;
ALTER TABLE second_passkeys ADD COLUMN backup_eligible INTEGER;
ALTER TABLE second_passkeys ADD COLUMN backed_up INTEGER;

-- Sign-in looks a passkey up by its credential id. Not unique: an id two accounts name signs in to neither.
CREATE INDEX IF NOT EXISTS second_passkeys_credential ON second_passkeys (credential_id);
