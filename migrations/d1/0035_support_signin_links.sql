-- otto/mamoru#488: support sign-in link. /ops issues a one-time link for one account; the page it opens asks the browser
-- for that account's stored credential id only (allowCredentials), which is how a non-discoverable credential (a
-- security key that keeps no resident passkey) can still sign. The assertion is verified like any sign-in. Additive only.
--
-- Written by /ops (insert only): token = 32 random bytes, base64url without padding (43 characters), sent to the owner
-- as https://<app host>/support-signin#<token>. Only its hash is stored:
--   token_hash = lowercase hex SHA-256 of the UTF-8 text 'mamoru:support-signin:v1' || char(10) || token
-- Read and spent by the app (apps/mamoru-app/src/api/auth/support-link.ts): used_at and attempts are its only writes.
CREATE TABLE support_signin_links (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  account_key TEXT NOT NULL,           -- the Base account (accounts.account_key) the link signs in to; nothing else
  created_at INTEGER NOT NULL,         -- unix seconds
  expires_at INTEGER NOT NULL,         -- unix seconds; at most one hour after created_at
  used_at INTEGER,                     -- unix seconds of the sign-in that spent it; NULL while unused
  attempts INTEGER NOT NULL DEFAULT 0, -- refused assertions; the link stops working at 5
  CHECK (expires_at > created_at AND expires_at - created_at <= 3600)
);
CREATE INDEX support_signin_links_account ON support_signin_links(account_key, created_at);
