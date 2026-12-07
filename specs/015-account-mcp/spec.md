# 015: Account MCP: the owner's own AI agent reads their account

Ticket: otto/mamoru#555 (milestone "Account MCP v1"). Related: #485 (read-only ops view, the pattern this reuses),
spec 010 (one authorization: the owner signs to create and to withdraw, nothing else).
Status: draft r4, 5 Dec 2026 (r4: approval verifier against consent phishing, fail-closed token parsing, limits before checks) (r2: review round 1: atomic refresh, on-chain owner checks, withdraw host per env; r3: round 2: a strict 10-minute owner bound, refresh spent only after the token is verified, undeployed Safe).

## Decision (owner, 5 Dec 2026)

- A remote MCP server lets the owner connect their own AI agent (Claude, ChatGPT, Cursor, any MCP client) to their
  Mamoru account.
- It runs as its own Worker, `apps/mamoru-mcp`, not as a route of `mamoru-app`.
- v1 reads one account and offers a withdraw link. The link opens the app, where the owner's passkey signs as today.
  **The MCP never signs, never moves funds, never changes owners, settings or the engine.**
- It is built in parallel to the open milestones: it touches no operator code and no hot file.

## Goals and non-goals

Goals: an owner asks their agent "how is my Mamoru doing, why is it waiting, what did I earn this week, take out 200"
and gets an answer from their own account, with their consent, revocable at any time.

Non-goals (v1): any write; any tool that takes an account as a parameter; reading another account; public stats
through the MCP (the public `/api/stats` already exists); prepare-and-sign flows (a later spec, if ever).

## Standards

| Area | Choice | Reference |
|---|---|---|
| Protocol | MCP spec 2026-07-28, Streamable HTTP transport, single endpoint `/mcp` | modelcontextprotocol.io/specification/2026-07-28 |
| Authorization | OAuth 2.1, authorization code + PKCE S256 only; no implicit, no password grant | MCP authorization 2026-07-28 |
| Discovery | Protected Resource Metadata at `/.well-known/oauth-protected-resource` (RFC 9728); AS metadata at `/.well-known/oauth-authorization-server` (RFC 8414); `WWW-Authenticate` with `resource_metadata` on 401 | RFC 9728, RFC 8414 |
| Client registration | Client ID Metadata Documents (CIMD) by default (`client_id_metadata_document_supported: true`); Dynamic Client Registration kept for compatibility, rate-limited, registrations expire | MCP client-registration 2026-07-28, draft-ietf-oauth-client-id-metadata-document |
| Audience | Resource indicators (RFC 8707): a token is minted for `https://mcp.mamoru.lol/mcp` and refused anywhere else; no token passthrough | RFC 8707 |
| Library | `@cloudflare/workers-oauth-provider` (CIMD behind its explicit option, needs `global_fetch_strictly_public`) + MCP server from the Agents SDK | github.com/cloudflare/workers-oauth-provider |

## Requirements

### Consent and grants

- **R1.** An MCP client is admitted only through the OAuth 2.1 code flow with PKCE S256. Requests without
  `code_challenge`, with `plain`, or with a `redirect_uri` that does not match the client's metadata exactly are refused.
- **R2.** Consent needs the owner's passkey. The consent screen lives on the app's own host (`app.mamoru.lol`,
  `beta.mamoru.lol`), because passkeys are scoped to that RP ID (AGENTS.md: do not change the RP ID). The MCP never
  sees the passkey or the assertion.
- **R3.** The WebAuthn challenge for consent has its own purpose, `'mcp-grant'`, bound to the consent request id and to
  the SHA-256 of (client_id, redirect_uri, scopes). A sign-in challenge cannot approve a grant, and a grant challenge
  cannot sign in or approve a different request.
- **R4.** The consent screen shows: the client's name and the host of its `client_id` (from CIMD) or "unverified client"
  (DCR), the redirect host, the scopes in plain words, and that the agent can read and cannot move money. A client whose
  `redirect_uri` host differs from its `client_id` host is shown with a warning.
- **R5.** A consent request lives at most 10 minutes and is spent once. Only its hash is stored.
- **R6.** Scopes v1: `account:read` (summary, positions, earnings), `activity:read` (activity). `withdraw:link` is part of
  `account:read` (it only builds a URL). Unknown scopes are refused, not ignored.
- **R7.** A grant names one user and one account. The account comes from the grant, never from a tool argument.
- **R8.** Access tokens live 30 minutes. Refresh tokens rotate on every use; reuse of a spent refresh token revokes the
  whole grant. Tokens are stored as hashes only (library default). A grant expires 90 days after consent, used or not.
  The library alone accepts the previous refresh token until its successor is used, so before every refresh exchange the
  MCP spends the presented token's SHA-256 in D1 through `spendRefresh` (primary key, `INSERT … ON CONFLICT DO NOTHING
  RETURNING`): atomic, so two concurrent uses cannot both pass. A second use revokes the D1 grant and the MCP's own grant
  state, and the exchange is refused. If the RPC fails, the exchange is refused (fail closed). Only a token the library
  would accept is spent: the MCP first compares it (constant time) with the grant's stored refresh-token hashes; a
  forged or unknown token is refused without touching D1, so nobody can revoke a grant they do not hold a token of.
  Accepted tradeoff: a refresh that fails after its spend (a lost response) makes the client reconnect.
- **R9.** The owner can revoke any grant. v1: revocation through support (/ops), and automatically when the account's
  owners change. Two sources, because D1 can lag the chain (a recovery completed before its new owner signs in):
  - D1 (every check): the account's owner records (Base owners, passkey, proven backup set, recoveries requested).
  - On-chain: at consent, `getOwners()` of the home Safe must answer and equal the set D1 expects, or no grant is made
    (the consent stays approved and unspent for a retry). That verified set is the grant's baseline; it is never adopted
    later from a first read.
  - Before answering any call whose last successful on-chain read is 10 minutes old or more, the owners are read again,
    synchronously. A change revokes. A failed read answers nothing (fail closed, not revoked) and is retried after 60 s.
    Bound: an on-chain owner change stops reads within 10 minutes plus the MCP's 60 s cache, with or without an outage.
  - A home Safe not deployed yet (no deposit) cannot be read: consent cannot complete until the first deposit deploys it.
  The "Connected agents" screen is new UI: it ships only with a mockup agreed by both product owners.
- **R10.** One environment per grant: a grant consented on beta is valid only on the beta MCP, and prod only on prod
  (prod and beta share D1).

### Tools

All tools declare `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`, an
`outputSchema`, and return `structuredContent` plus a short text rendering.

| Tool | Scope | Returns | Source (existing read) |
|---|---|---|---|
| `account_summary` | account:read | balance by chain, engine state (working, waiting and why, paused), last update time | `/api/accounts/:key/dashboard`, `funding` |
| `positions` | account:read | each position: pool, range, in or out of range, value, what the engine waits for | `funding` |
| `earnings` | account:read | earned (total, 7d, 30d), APR 7d/30d, vs USDC idle | `yield`, `vs-idle`, `value-series` |
| `activity` | activity:read | recent operations with chain, kind, amount, tx hash, status | `/api/accounts/:key/ops` |
| `withdraw_link` | account:read | a `<app of the grant's environment>/?withdraw=<amount>` URL (prod `app.mamoru.lol`, beta `beta.mamoru.lol`) and a sentence saying the owner signs it in the app | `funding` (withdrawable check) |

- **R11.** Tools read through the same handlers as Home and Portfolio, under a principal that may read only the
  account reads in `ACCOUNT_READS` (auth/ops-view.ts) for the granted account. A new read added to the app is not
  exposed to the MCP until it is added to the MCP's own allowlist.
- **R12.** Reads are served from D1 and the app's caches. A tool call never triggers an uncached RPC read on its own
  (rate limits below).
- **R13.** `withdraw_link` takes an optional amount (decimal string, USDC, > 0, at most the withdrawable balance it just
  read, max 2 decimals). It never pre-confirms anything: the link opens the existing withdraw dialog on Home with the
  amount filled in; the owner reviews and signs with the passkey as today. Without a session the app asks to sign in
  first, then opens the dialog.
- **R14.** Every string that originates on-chain or from a third party (token symbols, pool names, ENS names) is
  passed as a typed field, length-capped, with control and bidi characters stripped. No tool returns free prose built
  from such strings.

### Limits and audit

- **R15.** Per grant: 60 tool calls per minute, 2,000 per day. Per account across grants: 120 per minute. Over the limit:
  a tool error with `retry_after`, no partial data.
- **R16.** Every tool call is recorded: grant id, tool, time, outcome (ok, refused, limited, error), latency. No
  arguments beyond the withdraw amount, no results. Kept 90 days.
- **R17.** Consent, refresh reuse, revocation and expiry are recorded the same way.

## Architecture

```
MCP client ──HTTPS──> mamoru-mcp Worker (mcp.mamoru.lol)
                         │  OAuthProvider: /authorize /token /register, PRM + AS metadata, CIMD fetch
                         │  /mcp: McpAgent tools (bearer checked by the provider, audience = /mcp)
                         │
                         ├─ consent: 302 → app.mamoru.lol/connect#<request>  (passkey on the app's RP ID)
                         │            app records the approval (D1) → 302 → mcp.mamoru.lol/authorize/done?c=<id>
                         │
                         └─ service binding (RPC entrypoint, not reachable over HTTP) → mamoru-app `AgentReads`
                                 spendConsent(id, requestHash) → { userId, accountKey, env, scopes }
                                 read(grant, read, query)      → same Hono handler as Home, agent principal
                                 grantAlive(grant)             → owners unchanged, not revoked
```

- **RPC entrypoint, not a header.** `mamoru-app` exports a `WorkerEntrypoint` named `AgentReads`. The MCP's service
  binding names that entrypoint. It has no HTTP route, so nothing on the public internet can reach it or forge its
  principal. Inside, it calls the app's Hono `fetch` with an agent principal passed in the per-call `env` object
  (`AGENT_VIEW`), a key a public request never carries. `DeviceSessionAuth.current()` returns
  `{ userId, readOnly: true }` for it after the same `viewAllowsRequest`-style allowlist check as the ops view.
- **State.** OAuth clients, grants and tokens live in the MCP's own KV (`OAUTH_KV`, library schema, hashed tokens).
  Consent requests and approvals live in D1 (`agent_consents`, additive migration), because the app writes them. The
  grant id is written into the approval so the app can revoke it later (`agent_grants` row: user, account, client,
  scopes, env, created, revoked_at).
- **Revocation path.** The MCP checks `grantAlive` (D1, one indexed read, cached 60 s in the isolate) before each tool
  call. Revoking in D1 cuts every token of that grant within a minute; the MCP also deletes the grant in KV when it sees
  it revoked.
- **Hosts.** Prod: `mcp.mamoru.lol` → consent on `app.mamoru.lol`. Beta: `mcp-beta.mamoru.lol` → consent on
  `beta.mamoru.lol`. The environment is fixed per Worker by a var, not derived from the request.
- **Flag.** Off by default behind the ops flag `agent_mcp` (global and per account). With the flag off, `/authorize`
  returns a plain "not available yet" and `/mcp` answers 404 for every token.

## Threats

| # | Threat | Mitigation |
|---|---|---|
| T1 | Stolen access or refresh token | Read-only; 30-min access; rotating refresh spent once atomically in D1, reuse revokes (R8); audience-bound; grant revocable; 90-day grant expiry. DPoP (RFC 9449) when mainstream MCP clients send it. |
| T2 | Malicious client posing as a known one | CIMD shows the real `client_id` host; exact `redirect_uri` match; mismatch warning; DCR clients labelled "unverified". |
| T3 | Consent CSRF or replay | Consent request bound to its hash and spent once; `'mcp-grant'` challenge purpose; 10-min life; the approval is fetched by the MCP over RPC, never trusted from the browser redirect; `/authorize/done` requires the `__Host-` cookie set by `/authorize` in the same browser. |
| T3b | Consent phishing: the attacker starts the flow and sends the consent link to the victim, who approves with their passkey | On approval the app sends a one-time verifier only to the approving browser (`/authorize/done?c=<id>&v=<verifier>`, hash stored); `spendConsent` needs it, and `/authorize/done` also needs the starter's cookie: one browser must both start and approve. |
| T4 | Prompt injection through account data | R14: typed, capped, sanitized fields; no prose from third-party strings; no write tools to hijack. Residual: the client's own agent may combine our data with other tools; the consent screen says the agent can read this account. |
| T5 | Cross-account read | Account from the grant only (R7); the RPC principal checks the path's account key equals the grant's; test S6. |
| T6 | Forged internal principal | RPC entrypoint has no HTTP route; principal passed in per-call env, not a header; S7 sends the header from outside and is refused. |
| T7 | SSRF through CIMD fetch | Library fetch with `global_fetch_strictly_public`; HTTPS only; size and time caps; cached. |
| T8 | Abuse and cost | R15 limits; reads from D1 and caches (R12); DCR rate-limited per IP; registrations expire after 30 days unused. |
| T9 | Owner change (recovery, backup owner) leaves an old grant alive | D1 owner records on every check; at consent the on-chain owners must equal D1's; before answering, the home Safe's on-chain owners are re-read whenever the last successful read is 10 min old or more, a change revokes and a failed read answers nothing (R9). Bound: 10 min plus the MCP's 60 s cache. Limit: sleeves on other chains are not read separately; an owner change there alone is caught only through D1. |
| T10 | Beta grant used on prod | R10: env written into the grant and checked by the RPC; with D1 shared, every RPC write (spend, refresh, revoke, call log) is limited to grants of the caller's environment. |

## Scenarios

- **S1** (R1, R2, R3, R8) Given a CIMD client, when the owner consents with their passkey, then the client gets a token
  whose audience is `/mcp` and `account_summary` answers for that account.
- **S2** (R1) Given an authorize request without PKCE or with `plain`, then it is refused before any consent screen.
- **S3** (R3) Given a sign-in challenge, when it is used on the consent endpoint, then it is refused.
- **S4** (R5, T3) Given a spent consent, when its id is presented again, then `spendConsent` returns nothing.
- **S5** (R8) Given a refresh token already used, when it is used again, then the grant is revoked and both tokens fail.
- **S6** (R7, T5) Given a grant for account A, when the RPC is asked for a read of account B, then it is refused and
  recorded.
- **S7** (T6) Given a public request to `app.mamoru.lol` carrying any `AGENT_VIEW`-like header or cookie, then it gets
  no agent principal.
- **S8** (R9, T9) Given a live grant, when the account adds a backup owner, then the next tool call fails with
  "access revoked" within 60 s.
- **S8b** (R9, T9) Given a live grant, when a recovery completes on-chain and nothing in D1 records it yet, then the
  first call 10 minutes or more after the last successful owner read re-reads the owners before answering and the grant
  is revoked.
- **S8c** (R9) Given owner reads failing once the last successful read is 10 minutes old, then calls answer nothing at
  once, without revoking, and work again after a successful read.
- **S8d** (R9) Given on-chain owners that differ from D1's at consent time, then the consent is not spent.
- **S5c** (R8) Given a forged refresh token naming a real grant id, then it is refused and the grant is untouched.
- **S1c** (T3b) Given a consent approved in browser B, when browser A (which started it) opens `/authorize/done` without B's verifier, then nothing is spent.
- **S11b** (R15) Given calls refused for scope or arguments, then they count against the limits.
- **S2b** (R8) Given a token request with a repeated parameter or a media type other than `application/x-www-form-urlencoded`, then 400 and nothing is exchanged or spent.
- **S1b** (R2, T3) Given `/authorize/done` opened without the browser cookie set at `/authorize`, then it is refused
  and the consent is not spent.
- **S5b** (R8) Given two concurrent exchanges of the same refresh token, then at most one succeeds and the grant is revoked.
- **S9** (R13) Given `withdraw_link` with 200, then it returns `/?withdraw=200` and nothing is signed or queued; with
  more than the withdrawable balance, then a tool error.
- **S10** (R14) Given a token symbol with bidi and control characters, then the tool returns it stripped and capped.
- **S11** (R15) Given 61 calls in a minute on one grant, then the 61st is limited with `retry_after`.
- **S12** (R10) Given a beta grant, when its token is presented to the prod MCP, then 401.
- **S13** (flag) Given `agent_mcp` off, then `/authorize` says not available and `/mcp` answers 404.

## Tasks

| Task | What | Files | Accepts | Must not |
|---|---|---|---|---|
| T1 | App: `AgentReads` RPC entrypoint, agent principal in `DeviceSessionAuth`, allowlist shared with the ops view | `apps/mamoru-app/src/worker.ts`, `src/api/auth/agent-view.ts`, `src/api/auth/device-session.ts`, tests | S6, S7 | touch the operator or any POST route |
| T2 | App: consent store and `'mcp-grant'` challenge purpose; `spendConsent`, `grantAlive`, revocation on owner change | `migrations/d1/XXXX_agent_consents.sql`, `src/api/auth/agent-consent.ts`, `src/api/auth/challenge.ts`, tests | S3, S4, S8, S12 | change sign-in or onboarding behaviour |
| T3 | MCP Worker: OAuthProvider (CIMD on, DCR limited), PRM, flag gate, tools, limits, audit | `apps/mamoru-mcp/*` | S1, S2, S5, S9, S10, S11, S13 | call any app route over HTTP; hold any secret that can sign |
| T4 | Consent screen: mockup in the lab (`web/lab/agent-consent-dev.tsx`) for both product owners; the real `/connect` route only after their OK | `apps/mamoru-app/src/web/lab/*` | mockup agreed | ship a route or copy without that OK |
| T5 | Home: `?withdraw=<amount>` opens the existing withdraw dialog with the amount filled in | `src/web/routes/home.tsx` | S9 (app side) | add any element or text |
| T6 | Deploy: Worker, KV, custom domains, service binding, flag; beta first; deploy notes for the coordinator | `apps/mamoru-mcp/wrangler.jsonc`, `docs/process/` | S1 on beta with a test account | deploy prod outside the weekly train |

Order: T1 and T2 (app, one PR each) → T3 (stacked on neither; uses a stub binding in tests) → T5 → T4 mockup in
parallel → T6 after T1–T3 are on beta.
