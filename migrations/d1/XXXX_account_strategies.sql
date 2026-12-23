-- otto/mamoru#617 (spec 019 ST-04): the strategy an owner chose for one Safe, with the proof they approved it by.
-- Additive only.
--
-- Append-only: a choice is a new row, written when the owner approves, and the newest row of an account in its
-- environment is the one in force. No row: the policy the account runs. `id` never goes back or is used again: it is the
-- order of the choices, for the Worker and for the operator. `approved_at` is only shown.
-- Apply before the Worker that reads it. The operator's pull of the engine settings fails without the table (the operator
-- keeps the last settings it accepted): an empty list in its place would read as "nobody chose anything".
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/XXXX_account_strategies.sql
CREATE TABLE IF NOT EXISTS account_strategies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key TEXT NOT NULL CHECK (account_key = lower(account_key) AND account_key <> ''),
  env TEXT NOT NULL CHECK (env IN ('prod', 'beta')),
  strategy TEXT NOT NULL CHECK (strategy IN ('vault', 'policy')),
  policy_id TEXT,                      -- the signed policy a 'policy' row runs; none for 'vault'
  approved_at TEXT NOT NULL,
  proof_kind TEXT NOT NULL CHECK (proof_kind IN ('assertion', 'transaction')),
  proof_id TEXT NOT NULL UNIQUE,       -- the challenge the passkey signed, or the hash the policy transaction signs: once each
  proof_json TEXT NOT NULL,            -- what was checked, as received, so it can be checked again
  CHECK ((strategy = 'vault' AND policy_id IS NULL) OR (strategy = 'policy' AND policy_id IS NOT NULL AND policy_id <> '')),
  -- A hash in capitals is the same hash; a challenge is base64url, where case matters.
  CHECK (proof_id <> '' AND (proof_kind <> 'transaction' OR proof_id = lower(proof_id)))
);
CREATE INDEX IF NOT EXISTS account_strategies_newest ON account_strategies (account_key, env, id);
