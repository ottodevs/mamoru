-- otto/mamoru#613 (spec 018 RC-09): one credential id, one account, refused by D1 itself; and the block the owners a session
-- was issued under were read at. Additive only: a view, triggers and a column. Apply after 0055 and before second_passkey_live
-- is turned on (until then the flag reads as off):
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/0056_credential_once_and_session_owners_block.sql
--
-- Triggers only judge what is written from here on. Before the flag is turned on this must answer no rows (read only, once
-- this file is applied; it replaces the query in the header of 0055, which also listed an account's own row on another
-- network):
--
-- SELECT credential_id, COUNT(DISTINCT who) AS named, group_concat(DISTINCT who) AS by_whom FROM (
--   SELECT credential_id, COALESCE('user ' || user_id, place || ' of ' || account_key || ' ' || part) AS who FROM credential_names
-- ) GROUP BY credential_id HAVING COUNT(DISTINCT who) > 1;
--
-- Every place a credential id is kept. `user_id`: whose an account or a sign-up is; an account's rows on other networks
-- repeat its passkey under the same user. `part`: which passkey of the account it is, where there can be more than one.
CREATE VIEW credential_names AS
  SELECT passkey_credential_id AS credential_id, 'account' AS place, account_key, user_id, NULL AS part FROM accounts
  UNION ALL SELECT passkey_credential_id, 'sign-up', account_key, user_id, NULL FROM onboarding_pending
  UNION ALL SELECT credential_id, 'second passkey', account_key, NULL, lower(proxy) FROM second_passkeys
  UNION ALL SELECT credential_id, 'recovery', account_key, NULL, nonce FROM guardian_recovery_challenges WHERE new_owner IS NOT NULL;

-- The production Worker runs on this D1 and checks some of these places and not others. What it is told is what it already
-- answers for a passkey that is taken:
-- - accounts: the words of the unique index, which insertAccount reads as "already has an account" (400, nothing kept);
-- - onboarding_pending: the row is left out, as ON CONFLICT DO NOTHING leaves it out (400);
-- - guardian_recovery_challenges: the batch that names the new passkey fails whole, as on its unique index (409);
-- - second_passkeys: it has no such answer, so its request fails (500) with nothing kept, never "recorded".

CREATE TRIGGER accounts_credential_once BEFORE INSERT ON accounts
WHEN EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.passkey_credential_id AND n.user_id IS NOT NEW.user_id)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (accounts)');
END;

CREATE TRIGGER accounts_credential_once_update BEFORE UPDATE OF passkey_credential_id ON accounts
WHEN NEW.passkey_credential_id IS NOT OLD.passkey_credential_id
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.passkey_credential_id AND n.user_id IS NOT NEW.user_id)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (accounts)');
END;

CREATE TRIGGER onboarding_pending_credential_once BEFORE INSERT ON onboarding_pending
WHEN EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.passkey_credential_id)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER onboarding_pending_credential_once_update BEFORE UPDATE OF passkey_credential_id ON onboarding_pending
WHEN NEW.passkey_credential_id IS NOT OLD.passkey_credential_id
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.passkey_credential_id)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (onboarding_pending)');
END;

-- An upsert of the same passkey fires the insert's trigger first: its own row is not another one.
CREATE TRIGGER second_passkeys_credential_once BEFORE INSERT ON second_passkeys
WHEN EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.credential_id
  AND NOT (n.place = 'second passkey' AND n.account_key = NEW.account_key AND n.part = lower(NEW.proxy)))
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (second_passkeys)');
END;

CREATE TRIGGER second_passkeys_credential_once_update BEFORE UPDATE OF credential_id ON second_passkeys
WHEN NEW.credential_id IS NOT OLD.credential_id
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.credential_id)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (second_passkeys)');
END;

-- Two recoveries of one credential are refused by the unique index of 0043. A challenge is written before it names anyone.
CREATE TRIGGER guardian_recovery_credential_once BEFORE INSERT ON guardian_recovery_challenges
WHEN NEW.new_owner IS NOT NULL
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.credential_id AND n.place != 'recovery')
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (guardian_recovery_challenges)');
END;

CREATE TRIGGER guardian_recovery_credential_once_update BEFORE UPDATE OF new_owner, credential_id ON guardian_recovery_challenges
WHEN NEW.new_owner IS NOT NULL
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.credential_id AND n.place != 'recovery')
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (guardian_recovery_challenges)');
END;

-- The block accounts.session_owners was read at, by two providers; NULL, not known. An answer from a block before it is a
-- provider that is behind: it neither lets a removed signer back in nor ends the sessions of one just added. Last, so that a
-- database with this column has everything above.
ALTER TABLE accounts ADD COLUMN session_owners_block INTEGER;
