-- otto/mamoru#613 (spec 018 RC-09): one credential id, one account, refused by D1 itself; approve_any_passkey never leaves an
-- account without the passkey it lives on; and the block the owners a session was issued under were read at. Additive only:
-- views, triggers and a column. Apply after 0055 and before second_passkey_live is turned on (until then the flag reads as
-- off):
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
-- Twice: a run that stopped midway is finished by running the file again. The ALTER, last, is the only statement that fails on
-- a second run ("duplicate column name: session_owners_block"): then everything above it is there.
--
-- The way back, only while second_passkey_live is off (the column stays, and nothing reads it with the flag off):
--
-- DROP TRIGGER IF EXISTS approve_any_passkey_kept;
-- DROP VIEW IF EXISTS approve_any_passkey_covers;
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

-- For each change that leaves approve_any_passkey on, the accounts it covers that have a second passkey which has signed in.
-- The scope is read as the app reads it (readOpsFlagState and parseScope in apps/mamoru-app/src/api/ops-flags.ts): the newest
-- one that is set, `*` or none ever set for everyone, a list by commas or in JSON; what is not a list of strings is nobody.
CREATE VIEW IF NOT EXISTS approve_any_passkey_covers AS
  SELECT c.id AS change_id, a.account_key
  FROM (
    SELECT f.id, COALESCE((
      SELECT trim(s.accounts, char(32, 9, 10, 13)) FROM ops_flag_changes s
      WHERE s.flag = f.flag AND s.id <= f.id AND s.accounts IS NOT NULL ORDER BY s.id DESC LIMIT 1
    ), '*') AS scope
    FROM ops_flag_changes f WHERE f.flag = 'approve_any_passkey' AND f.enabled = 1
  ) c
  JOIN accounts a ON EXISTS (SELECT 1 FROM second_passkeys p WHERE p.account_key = a.account_key AND p.verified_at IS NOT NULL)
  WHERE c.scope = '*' OR EXISTS (
    SELECT 1 FROM json_each(CASE
      WHEN c.scope LIKE '{%' THEN '[]'
      WHEN c.scope NOT LIKE '[%' THEN '[' || replace(json_quote(c.scope), ',', '","') || ']'
      WHEN NOT json_valid(c.scope) THEN '[]'
      WHEN EXISTS (SELECT 1 FROM json_each(c.scope) i WHERE i.type != 'text') THEN '[]'
      ELSE c.scope
    END) j WHERE lower(trim(j.value, char(32, 9, 10, 13))) IN (lower(a.account_key), lower(a.address))
  );

-- An account can live on its second passkey: the first one is lost and still an owner, and removing it is refused. Out of the
-- scope only the first one approves, so the owner could no longer withdraw or stop. Turning the flag off, or a scope without
-- that account, is refused with how many it would lock; /ops shows these words, and SQL by hand gets them too. An account it
-- did not cover before is not counted. To do it all the same, drop this trigger first.
CREATE TRIGGER IF NOT EXISTS approve_any_passkey_kept AFTER INSERT ON ops_flag_changes
WHEN NEW.flag = 'approve_any_passkey' AND EXISTS (
  SELECT account_key FROM approve_any_passkey_covers
  WHERE change_id = (SELECT MAX(id) FROM ops_flag_changes WHERE flag = NEW.flag AND id < NEW.id)
  EXCEPT SELECT account_key FROM approve_any_passkey_covers WHERE change_id = NEW.id
)
BEGIN
  SELECT RAISE(ABORT, 'approve_any_passkey would no longer cover ' || (SELECT COUNT(*) FROM (
    SELECT account_key FROM approve_any_passkey_covers
    WHERE change_id = (SELECT MAX(id) FROM ops_flag_changes WHERE flag = NEW.flag AND id < NEW.id)
    EXCEPT SELECT account_key FROM approve_any_passkey_covers WHERE change_id = NEW.id
  )) || ' account(s) with a second passkey that signs in, and could lock them out of their money: keep them in its scope');
END;

-- The block accounts.session_owners was read at, by two providers; NULL, not known. An answer from a block before it is a
-- provider that is behind: it neither lets a removed signer back in nor ends the sessions of one just added. Last, so that a
-- database with this column has everything above.
ALTER TABLE accounts ADD COLUMN session_owners_block INTEGER;
