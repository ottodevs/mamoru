-- otto/mamoru#496: a second passkey is a backup owner through its SafeWebAuthnSignerProxy. The backup kind columns of
-- 0037_backup_owner.sql take 'passkey' as well. Lossless: every row and column is copied as it is.
--
-- SQLite cannot change a CHECK in place, so both tables are rebuilt (create the new table, copy, drop, rename, index
-- again). After applying, the row counts match the ones before and no *_new table is left. The old Worker keeps working against this
-- schema (same columns, same names, a wider CHECK). Apply before the Worker that issues 'passkey' challenges.

CREATE TABLE backup_owner_challenges_new (
  nonce TEXT PRIMARY KEY CHECK (length(nonce) = 43),
  account_key TEXT NOT NULL,
  backup TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('recovery-file', 'wallet', 'passkey')),
  issued_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  CHECK (length(backup) = 42)
);
INSERT INTO backup_owner_challenges_new (nonce, account_key, backup, kind, issued_at, expires_at, used_at)
  SELECT nonce, account_key, backup, kind, issued_at, expires_at, used_at FROM backup_owner_challenges;
DROP TABLE backup_owner_challenges;
ALTER TABLE backup_owner_challenges_new RENAME TO backup_owner_challenges;
CREATE INDEX backup_owner_challenges_account ON backup_owner_challenges(account_key, expires_at);

CREATE TABLE account_owner_sets_new (
  account_key TEXT PRIMARY KEY,
  backup TEXT NOT NULL,
  backup_kind TEXT NOT NULL CHECK (backup_kind IN ('recovery-file', 'wallet', 'passkey')),
  verified_at TEXT NOT NULL,
  owners_json TEXT,
  home_tx TEXT,
  updated_at TEXT NOT NULL
);
INSERT INTO account_owner_sets_new (account_key, backup, backup_kind, verified_at, owners_json, home_tx, updated_at)
  SELECT account_key, backup, backup_kind, verified_at, owners_json, home_tx, updated_at FROM account_owner_sets;
DROP TABLE account_owner_sets;
ALTER TABLE account_owner_sets_new RENAME TO account_owner_sets;
