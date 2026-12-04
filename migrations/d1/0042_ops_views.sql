-- otto/mamoru#485: /ops opens an account's Home and Portfolio read-only, as its owner sees them. Additive only.
--
-- One row per view. Written by /ops (insert only) when an allowlisted operator asks to view an account: a 32-byte
-- random token, base64url without padding (43 characters), opened once at https://<app host>/ops-view#<token>.
-- Only its hash is stored:
--   token_hash = lowercase hex SHA-256 of the UTF-8 text 'mamoru:ops-view:v1' || char(10) || token
-- The row is the record of the view: who asked (viewer), which account, when it was issued and when it was opened.
-- Read and spent by the app (apps/mamoru-app/src/api/auth/ops-view.ts): opened_at is its only write. The session it
-- opens is read-only: the app refuses every request that is not a read while it is in place.
CREATE TABLE ops_views (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  account_key TEXT NOT NULL,   -- the account (accounts.account_key) to view; its owner's Home opens
  viewer TEXT NOT NULL,        -- the /ops operator who asked for the view (their allowlisted sign-in)
  env TEXT NOT NULL CHECK (env IN ('prod', 'beta')), -- the app the view opens on (accounts.env); refused on the other
  created_at INTEGER NOT NULL, -- unix seconds
  expires_at INTEGER NOT NULL, -- unix seconds; at most ten minutes after created_at
  opened_at INTEGER,           -- unix seconds the view was opened; NULL while unused
  CHECK (expires_at > created_at AND expires_at - created_at <= 600)
);
CREATE INDEX ops_views_account ON ops_views(account_key, created_at);
