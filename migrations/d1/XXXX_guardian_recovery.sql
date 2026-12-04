-- otto/mamoru#497: a recovery started with the recovery file (guardian of the 7-day recovery module, #512) for a new
-- passkey owner. Additive only.
--
-- guardian_recovery_challenges: the nonce of the text the recovery file signs to ask for a recovery
-- (recoveryRequestMessage: site, account, guardian, new owner, chains, nonce, issued_at). Issued with no session (the
-- passkey is lost), single use, bound to one account, 10 minutes. The prepare that spends it writes the new passkey it
-- named (credential id and key) and the operator's prepare id, so the request that follows names that prepare and is
-- recorded with it; once the home Safe's owners are exactly that passkey's proxy, the passkey signs in to the account
-- (bound_at) and the account's first passkey no longer does. Rows that never named a passkey are swept once expired; the others are kept (they hold the new passkey even when the
-- request's answer never arrived).
CREATE TABLE IF NOT EXISTS guardian_recovery_challenges (
  nonce TEXT PRIMARY KEY CHECK (length(nonce) = 43),
  account_key TEXT NOT NULL,           -- the Base account (accounts.account_key)
  issued_at TEXT NOT NULL,             -- ISO time written into the signed text
  expires_at INTEGER NOT NULL,         -- unix ms
  used_at INTEGER,                     -- unix ms of the prepare that spent it; NULL while unused
  guardian TEXT,                       -- set by that prepare: the recovery file's address
  new_owner TEXT,                      -- the new passkey's SafeWebAuthnSignerProxy
  credential_id TEXT,                  -- the new passkey's WebAuthn credential id (base64url)
  passkey_x TEXT,
  passkey_y TEXT,
  prepare_id TEXT,                     -- the operator's prepare answered for it: the request must name it
  bound_at TEXT,                       -- set when the new passkey first signs in after the home Safe shows it as the one owner; cleared when a newer recovery of the account binds
  checked_at TEXT,                     -- last read of the home Safe's owners that still showed the new passkey's proxy
  sign_count INTEGER                   -- the new passkey's WebAuthn signature counter at sign-in (never the lost passkey's)
);
CREATE INDEX IF NOT EXISTS guardian_recovery_challenges_account ON guardian_recovery_challenges(account_key, expires_at);
-- One named passkey, one recovery row: a credential never maps to two accounts.
CREATE UNIQUE INDEX IF NOT EXISTS guardian_recovery_challenges_credential ON guardian_recovery_challenges(credential_id) WHERE new_owner IS NOT NULL;
CREATE INDEX IF NOT EXISTS guardian_recovery_challenges_unnamed ON guardian_recovery_challenges(expires_at) WHERE new_owner IS NULL;

-- guardian_recoveries: each recovery the operator started on chain (a record; the chain is the truth). The new passkey's
-- credential is kept so the device that asked can sign in once the recovery is final.
CREATE TABLE IF NOT EXISTS guardian_recoveries (
  account_key TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  safe TEXT NOT NULL,
  guardian TEXT NOT NULL,
  new_owner TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  passkey_x TEXT NOT NULL,
  passkey_y TEXT NOT NULL,
  execute_after INTEGER NOT NULL,      -- unix seconds, from the module
  tx_hash TEXT,
  requested_at TEXT NOT NULL,
  unblocked_at TEXT,                   -- ops lifted the block this request (finished, never bound) puts on the next recovery
  PRIMARY KEY (account_key, chain_id, execute_after)
);
