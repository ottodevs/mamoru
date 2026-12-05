-- Spec 015 (otto/mamoru#556, #557): the account MCP. Additive only.
-- agent_consents: a consent request the MCP opened, approved by the owner's passkey on the app, spent once by the MCP.
--   Only the SHA-256 of the request id is stored (spec 015 R5). Lives at most 10 minutes (CHECK, checked again in code).
-- agent_grants: one per spent consent; the MCP's OAuth grant points at it. Revoked when the owner set changes (T9).
-- agent_refresh_spent: each refresh token the MCP presented, spent once (atomic in D1); a second use revokes the grant (R8).
-- agent_calls: the call log (R16, R17), no arguments beyond the withdraw amount, never a result. Kept 90 days.
CREATE TABLE IF NOT EXISTS agent_consents (
  id_hash TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_id_host TEXT,
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  env TEXT NOT NULL CHECK (env IN ('prod', 'beta')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at - created_at <= 600),
  approved_user_id TEXT,
  approved_account_key TEXT,
  approved_at INTEGER,
  -- SHA-256 of the one-time verifier sent only to the browser that approved (spec 015 R3, consent phishing).
  verifier_hash TEXT,
  spent_at INTEGER,
  grant_id TEXT
);
CREATE INDEX IF NOT EXISTS agent_consents_expires ON agent_consents (expires_at);

CREATE TABLE IF NOT EXISTS agent_grants (
  grant_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  scopes TEXT NOT NULL,
  env TEXT NOT NULL CHECK (env IN ('prod', 'beta')),
  owners_hash TEXT NOT NULL,
  -- The home Safe's owners as read on-chain (sorted, lowercase JSON), re-read every few minutes (spec 015 R9, T9).
  owners_onchain TEXT,
  owners_checked_at INTEGER,
  owners_read_ok_at INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_reason TEXT
);
CREATE INDEX IF NOT EXISTS agent_grants_account ON agent_grants (account_key);

CREATE TABLE IF NOT EXISTS agent_refresh_spent (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  spent_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_refresh_spent_grant ON agent_refresh_spent (grant_id);

CREATE TABLE IF NOT EXISTS agent_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  grant_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'limited', 'error', 'consent', 'revoked')),
  latency_ms INTEGER NOT NULL,
  amount TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_calls_grant_at ON agent_calls (grant_id, at);
CREATE INDEX IF NOT EXISTS agent_calls_at ON agent_calls (at);
