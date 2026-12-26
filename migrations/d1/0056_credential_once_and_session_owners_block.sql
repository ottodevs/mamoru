-- otto/mamoru#613 (spec 018 RC-09): one credential id, one account, refused by D1 itself; and the block the owners a session
-- was issued under were read at. Additive only: a view, triggers and a column. Apply after 0055 and before
-- second_passkey_live is turned on (until then the flag reads as off):
-- bunx wrangler d1 execute mamoru --remote --file migrations/d1/0056_credential_once_and_session_owners_block.sql
--
-- BEFORE this file (read only; it uses nothing this file adds) this must answer no rows. Triggers judge only what is written
-- from here on: an id that is named twice already stays so, signs in to nothing once the flag is on, and its account gets no
-- row on another network. It replaces the query in the header of 0055, which also listed an account's own row on another
-- network:
--
-- SELECT credential_id, COUNT(DISTINCT who) AS named, group_concat(DISTINCT who) AS by_whom FROM (
--   SELECT passkey_credential_id AS credential_id, 'user ' || user_id AS who FROM accounts
--   UNION ALL SELECT passkey_credential_id, 'user ' || user_id FROM onboarding_pending
--   UNION ALL SELECT credential_id, 'second passkey of ' || account_key || ' ' || lower(proxy) FROM second_passkeys
--   UNION ALL SELECT credential_id, 'recovery of ' || account_key || ' ' || nonce FROM guardian_recovery_challenges WHERE new_owner IS NOT NULL
-- ) GROUP BY credential_id HAVING COUNT(DISTINCT who) > 1;
--
-- Twice: the ALTER, last, is the only statement that fails on a second run ("duplicate column name: session_owners_block").
-- wrangler applies a file whole or not at all, so a run that failed is run again as it is.
--
-- The way back, only while second_passkey_live is off (the column stays; without the view the flag reads as off):
--
-- DROP TRIGGER IF EXISTS accounts_credential_once;
-- DROP TRIGGER IF EXISTS accounts_credential_once_update;
-- DROP TRIGGER IF EXISTS onboarding_pending_credential_once;
-- DROP TRIGGER IF EXISTS onboarding_pending_credential_once_update;
-- DROP TRIGGER IF EXISTS second_passkeys_credential_once;
-- DROP TRIGGER IF EXISTS second_passkeys_credential_once_update;
-- DROP TRIGGER IF EXISTS second_passkeys_verified_kept;
-- DROP TRIGGER IF EXISTS guardian_recovery_credential_once;
-- DROP TRIGGER IF EXISTS guardian_recovery_credential_once_update;
-- DROP VIEW IF EXISTS credential_names;
--
-- After the way back, run this file again before any switch goes on, without its last statement: the column is there, and the
-- ALTER would take the rest back with it:
-- grep -v '^ALTER TABLE' migrations/d1/0056_credential_once_and_session_owners_block.sql > /tmp/0056-again.sql
-- bunx wrangler d1 execute mamoru --remote --file /tmp/0056-again.sql
--
-- Every place a credential id is kept. `user_id`: whose an account or a sign-up is; an account's rows on other networks
-- repeat its passkey under the same user. `part`: which passkey of the account it is, where there can be more than one.
CREATE VIEW IF NOT EXISTS credential_names AS
  SELECT passkey_credential_id AS credential_id, 'account' AS place, account_key, user_id, NULL AS part FROM accounts
  UNION ALL SELECT passkey_credential_id, 'sign-up', account_key, user_id, NULL FROM onboarding_pending
  UNION ALL SELECT credential_id, 'second passkey', account_key, NULL, lower(proxy) FROM second_passkeys
  UNION ALL SELECT credential_id, 'recovery', account_key, NULL, nonce FROM guardian_recovery_challenges WHERE new_owner IS NOT NULL;

-- Two Workers run on this D1. What each is told is what it already answers for a passkey that is taken:
-- - accounts, the only one of these the production Worker writes: the words of the unique index, which insertAccount reads as
--   "already has an account" (400, nothing kept);
-- - onboarding_pending: the row is left out, as ON CONFLICT DO NOTHING leaves it out (400);
-- - guardian_recovery_challenges: the batch that names the new passkey fails whole, as on its unique index (409);
-- - second_passkeys: a Worker from before this file has no such answer, so its request fails (500) with nothing kept, never
--   "recorded"; the one this file comes with answers 409.

CREATE TRIGGER IF NOT EXISTS accounts_credential_once BEFORE INSERT ON accounts
WHEN EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.passkey_credential_id AND n.user_id IS NOT NEW.user_id)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (accounts)');
END;

CREATE TRIGGER IF NOT EXISTS accounts_credential_once_update BEFORE UPDATE OF passkey_credential_id ON accounts
WHEN NEW.passkey_credential_id IS NOT OLD.passkey_credential_id
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.passkey_credential_id AND n.user_id IS NOT NEW.user_id)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (accounts)');
END;

CREATE TRIGGER IF NOT EXISTS onboarding_pending_credential_once BEFORE INSERT ON onboarding_pending
WHEN EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.passkey_credential_id)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS onboarding_pending_credential_once_update BEFORE UPDATE OF passkey_credential_id ON onboarding_pending
WHEN NEW.passkey_credential_id IS NOT OLD.passkey_credential_id
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.passkey_credential_id)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (onboarding_pending)');
END;

-- An upsert of the same passkey fires the insert's trigger first: its own row is not another one.
CREATE TRIGGER IF NOT EXISTS second_passkeys_credential_once BEFORE INSERT ON second_passkeys
WHEN EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.credential_id
  AND NOT (n.place = 'second passkey' AND n.account_key = NEW.account_key AND n.part = lower(NEW.proxy)))
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (second_passkeys)');
END;

CREATE TRIGGER IF NOT EXISTS second_passkeys_credential_once_update BEFORE UPDATE OF credential_id ON second_passkeys
WHEN NEW.credential_id IS NOT OLD.credential_id
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.credential_id)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (second_passkeys)');
END;

-- The id of a passkey that has signed in is right, and an authenticator never changes it: another one would leave the passkey
-- unable to sign in or approve. Until it signs in a wrong id can still be corrected. The words are again those of a taken id.
CREATE TRIGGER IF NOT EXISTS second_passkeys_verified_kept BEFORE UPDATE OF credential_id ON second_passkeys
WHEN OLD.verified_at IS NOT NULL AND NEW.credential_id IS NOT OLD.credential_id
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: second_passkeys.credential_id (it has signed in: its id does not change)');
END;

-- Two recoveries of one credential are refused by the unique index of 0043. A challenge is written before it names anyone.
CREATE TRIGGER IF NOT EXISTS guardian_recovery_credential_once BEFORE INSERT ON guardian_recovery_challenges
WHEN NEW.new_owner IS NOT NULL
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.credential_id AND n.place != 'recovery')
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (guardian_recovery_challenges)');
END;

CREATE TRIGGER IF NOT EXISTS guardian_recovery_credential_once_update BEFORE UPDATE OF new_owner, credential_id ON guardian_recovery_challenges
WHEN NEW.new_owner IS NOT NULL
  AND EXISTS (SELECT 1 FROM credential_names n WHERE n.credential_id = NEW.credential_id AND n.place != 'recovery')
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: credential_names.credential_id (guardian_recovery_challenges)');
END;

-- The block accounts.session_owners was read at, by two providers; NULL, not known. An answer from a block before it is a
-- provider that is behind: it neither lets a removed signer back in nor ends the sessions of one just added. Last, and
-- on one line: the way back above leaves it out.
ALTER TABLE accounts ADD COLUMN session_owners_block INTEGER;
