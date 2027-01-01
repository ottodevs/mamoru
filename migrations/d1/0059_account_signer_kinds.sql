-- otto/mamoru#636: every signer an account proved it holds, and what it is. account_owner_sets names one (the last one added),
-- so with a third signer Mamoru no longer knew the one before: a wallet the owner had proven was then listed as a signer
-- Mamoru cannot sign with, and not counted.
-- A row says that the owner proved this address once. Whether it is a signer now is read from the Safe, never from here.
-- Additive only. Apply before the Worker that writes it (without the table the last signer is known, as before):
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/0059_account_signer_kinds.sql
CREATE TABLE IF NOT EXISTS account_signer_kinds (
  account_key TEXT NOT NULL,   -- the Base account
  signer TEXT NOT NULL,        -- lowercase address
  kind TEXT NOT NULL CHECK (kind IN ('wallet', 'passkey')),
  proven_at TEXT NOT NULL,     -- ISO time the proof of possession checked
  PRIMARY KEY (account_key, signer)
);
INSERT OR IGNORE INTO account_signer_kinds (account_key, signer, kind, proven_at)
  SELECT account_key, lower(backup), backup_kind, verified_at FROM account_owner_sets WHERE backup_kind IN ('wallet', 'passkey');
