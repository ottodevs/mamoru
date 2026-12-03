-- otto/mamoru#495: a new account proves a second method (recovery file or own wallet) before it exists. Additive only.
--
-- onboarding_pending: a passkey that registered and proved possession, waiting for its second method. One per session
-- user and one per credential id. No account row and no address exist for it: the address is derived only when the
-- backup is known, because the Safe is created with the owners [passkey signer, backup]. account_key is chosen here so
-- the backup's signed text can name the Safe it will own. Deleted when the account is created; an expired row is
-- refused (the passkey registers again).
CREATE TABLE onboarding_pending (
  user_id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL UNIQUE,
  passkey_credential_id TEXT NOT NULL UNIQUE,
  passkey_x TEXT NOT NULL,
  passkey_y TEXT NOT NULL,
  env TEXT NOT NULL CHECK (env IN ('prod', 'beta')),
  passkey_backup_eligible INTEGER,     -- BE/BS of the possession assertion (#489), copied to the account row
  passkey_backed_up INTEGER,
  passkey_transports TEXT,             -- JSON array, as on accounts
  verified_at TEXT NOT NULL,           -- ISO time the passkey proved possession
  expires_at TEXT NOT NULL             -- ISO time after which the second method is refused
);
