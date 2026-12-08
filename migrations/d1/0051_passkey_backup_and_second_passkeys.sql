-- Security panel round 2 (otto/mamoru#512): the owner's own tick "my passkey is backed up" (iCloud Keychain, Google
-- Password Manager, a password manager), per account. Mamoru cannot see a passkey's backup, so this is only the owner's
-- word; it raises the top security level and never counts as a signing or recovery method. One row while ticked.
-- Additive only. Apply before the Worker that reads it (the session reads it as not ticked while the table is missing):
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/0051_passkey_backup_and_second_passkeys.sql
-- Bound to the account's passkey as it was when ticked (accounts.passkey_credential_id): a new passkey (after a recovery)
-- reads as not backed up until it is ticked again.
CREATE TABLE IF NOT EXISTS passkey_backup_acks (
  account_key TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL,
  acked_at TEXT NOT NULL
);

-- A second passkey added as a signer from the Security panel (otto/mamoru#496): its public key and credential id, so
-- Mamoru knows the signer behind the SafeWebAuthnSignerProxy owner it added (account_owner_sets keeps only the proxy
-- address). Public data: the proxy address is computed from the key, and the Worker records a key only when that
-- computed address is the account's confirmed passkey backup. Until a row is here, that owner counts as unusable.
CREATE TABLE IF NOT EXISTS second_passkeys (
  account_key TEXT NOT NULL,
  proxy TEXT NOT NULL,          -- lowercase SafeWebAuthnSignerProxy address (the Safe owner)
  credential_id TEXT NOT NULL,  -- base64url
  x TEXT NOT NULL,              -- 0x, 32 bytes
  y TEXT NOT NULL,              -- 0x, 32 bytes
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_key, proxy)
);
