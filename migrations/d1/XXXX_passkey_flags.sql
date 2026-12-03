-- otto/mamoru#489: what the authenticator said about the passkey's copies, so a device-bound passkey can be told from a synced one.
-- passkey_backup_eligible / passkey_backed_up: the BE and BS flags of authenticatorData (WebAuthn L3 6.1), 1 or 0.
-- passkey_transports: JSON array of the transports create() reported (usb, nfc, ble, internal, hybrid, smart-card), registration only.
-- Set at registration and refreshed at every successful sign-in. NULL on accounts that have not signed in since this migration:
-- unknown, not "no backup".
-- Ops list: SELECT account_key, address, passkey_backup_eligible, passkey_backed_up, passkey_transports FROM accounts WHERE passkey_backup_eligible = 0 AND is_test = 0;
ALTER TABLE accounts ADD COLUMN passkey_backup_eligible INTEGER;
ALTER TABLE accounts ADD COLUMN passkey_backed_up INTEGER;
ALTER TABLE accounts ADD COLUMN passkey_transports TEXT;
