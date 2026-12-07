-- otto/mamoru#495: the landing's terms and risks a new account accepted, in the same step as its second way in.
-- Additive. One row per account and version; written by POST /api/onboarding/second-method right after the account.
CREATE TABLE IF NOT EXISTS terms_acceptances (
  account_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  terms_version TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  PRIMARY KEY (account_key, terms_version)
);
