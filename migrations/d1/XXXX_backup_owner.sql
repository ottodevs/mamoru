-- otto/mamoru#507: a backup owner on the account's Safe (#493). Additive only.
--
-- backup_owner_challenges: the text a backup signs to prove the owner holds it (personal_sign of
-- backupOwnerChallenge(account, backup, nonce, issued_at)). Written by the app when it issues a challenge; spent once, by
-- the prepare that checks the proof (used_at). A nonce is single use, bound to one account and one backup, and lives
-- at most 10 minutes. nonce = 32 random bytes, base64url without padding (43 characters).
CREATE TABLE backup_owner_challenges (
  nonce TEXT PRIMARY KEY CHECK (length(nonce) = 43),
  account_key TEXT NOT NULL,           -- the Base account (accounts.account_key) the proof is for; nothing else
  backup TEXT NOT NULL,                -- the backup address, checksummed
  kind TEXT NOT NULL CHECK (kind IN ('recovery-file', 'wallet')),
  issued_at TEXT NOT NULL,             -- ISO time written into the signed text
  expires_at INTEGER NOT NULL,         -- unix ms
  used_at INTEGER,                     -- unix ms of the prepare that spent it; NULL while unused
  CHECK (length(backup) = 42)
);
CREATE INDEX backup_owner_challenges_account ON backup_owner_challenges(account_key, expires_at);

-- account_owner_sets: the owner set the account is meant to hold on every chain, in getOwners order (#494). Written by the
-- app: the backup once its proof checked (verified_at), the owner set once the add is confirmed on the home Safe
-- (owners_json, home_tx). Safes of the account not deployed yet (an Ethereum sibling, a remote) must be brought to this
-- set right after their deployment. accounts.owners_json is left as it is: it is the set the Safe was created with, which
-- derives its address.
CREATE TABLE account_owner_sets (
  account_key TEXT PRIMARY KEY,        -- the Base account
  backup TEXT NOT NULL,
  backup_kind TEXT NOT NULL CHECK (backup_kind IN ('recovery-file', 'wallet')),
  verified_at TEXT NOT NULL,           -- ISO time the proof of possession checked
  owners_json TEXT,                    -- JSON array of addresses in getOwners order, once confirmed on the home Safe
  home_tx TEXT,                        -- transaction hash of the add on the home Safe, when known
  updated_at TEXT NOT NULL
);
