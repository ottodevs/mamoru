-- otto/mamoru#462: when the account's passkey last proved it can sign (an assertion verified against the stored key).
-- Set at registration (which now requires that proof) and at every successful sign-in. NULL on accounts created before
-- this migration that have not signed in since: their passkey was registered from create() alone.
-- Ops list: SELECT account_key, address, env, created_at FROM accounts WHERE passkey_verified_at IS NULL AND is_test = 0;
ALTER TABLE accounts ADD COLUMN passkey_verified_at TEXT;
