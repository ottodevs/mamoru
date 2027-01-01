# 017: Dependencies and the risk each one carries

What the account, signing and session path depends on today, what this spec adds, and what we keep, replace or drop.
Addresses are in `packages/registry/{base,monad,ethereum}.json` unless the row says otherwise. Read at origin/main
`f467357b`, 18 Dec 2026.

Failure kinds: **theft** (someone moves the user's money), **freeze** (money stays but nobody can move it for a while),
**liveness** (the engine or the app stops; the owner can still act), **privacy**.

## On chain

| Piece | Role | Authority over the Safe | Upgradeable | Worst failure | Verdict |
|---|---|---|---|---|---|
| Safe 1.4.1: SafeL2, SafeProxyFactory, MultiSend, MultiSendCallOnly, SafeModuleSetup 0.3.0 | the account | all | no | theft through an owner key | keep |
| Safe7579 adapter and launchpad | enabled Safe module and fallback handler | full: executes for validators and executors, answers ERC-1271 | no | theft on every account if its routing or ERC-1271 path fails | keep (closed decision); T0: Sourcify exact match to tag v1.0.0, which is the last Ackee review (commit `d961421`, July 2024; C1, H1, H2 fixed) plus unused imports, a comment and one event |
| SmartSession | installed validator | a session is bounded by its policies; SmartSession itself is not | no | a policy bug: within that session; a SmartSession bug (validation or ENABLE bypass): theft on every account | keep (closed decision); T0: source equals tag v1.0.0, which is the Renascence update review (`821a4f5`, December 2024) with its two medium findings fixed; earlier Cantina (August 2024) and Renascence (October 2024) reviews |
| OwnableValidator | session key check | inside SmartSession | no | as above | keep; T0: source equals Ackee's last fix review of the core modules (`ccf1a42`) |
| UniActionPolicy, TimeFramePolicy, UsageLimitPolicy | Rhinestone policies used by older generations and by V4's `registerRemote` pin | inside sessions | no | within the session | keep while a live session uses them |
| ERC-7484 ModuleRegistry and the Rhinestone attester | module attestations checked by Safe7579, and by SmartSession's owner `enableSessions` for every policy and for the session validator (module type 7) | none directly | the attester can revoke | liveness: a revoked attestation blocks a module for every Safe that trusts the attester | keep self-attestation (the production enable flow); stop trusting the Rhinestone attester: every account trusts it today by construction (`registryTrustCalls`, threshold 1 with the Safe itself), so set engine moves each Safe to itself (OA-27); same runtime code on the three chains except two immutables (cached EIP-712 domain separator and chain id) |
| SafeWebAuthnSharedSigner | first passkey as owner | owner | no | theft if a forged P-256 signature passes | keep; T0: source equals Certora's final audit commit of passkey 0.2.1 (`c3a4d06`) |
| SafeWebAuthnSignerFactory 0.2.0 and its singleton | second passkey, security keys | owner | no | as above | keep; pinned on Base only. T0: Ethereum has it with Base's code, singleton and `getSigner`; Monad mainnet has no code at its address, so a second passkey cannot sign there until the replay in `packages/scenarios/monad/webauthn-factory.ts` runs (T1 replays it on a fork) |
| P-256 precompile `0x100`, `P256Verifier` fallback | signature math | inside the signers | no | as above | keep; T0 runs known vectors on the three RPCs, never `eth_getCode(0x100)`, and checks the fallback's address and code hash on the three chains: the verifiers are part of every signer's address and of `ownersHash` |
| Candide SocialRecoveryModule 0.0.1 (7-day delay) | guardian recovery (#512) | sets a new owner list after the delay | no | theft if the guardian key leaks and nobody cancels within 7 days | keep; T0: same runtime code on the three chains; source equals candide-contracts `113d3c0` (tag recovery/v0.1.0), the commit of Ackee's final audit, later reviewed by Nethermind and Certora; this spec lets one approval cancel on every chain |
| Canonical deterministic deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C` | CREATE2 for V4 and the validator | none after deployment | no | a chain without it cannot host the validator at the shared address | keep; T0 checks it on the three chains |
| EntryPoint v0.7 | userOps for sessions and for approvals: the operation hash, the nonce (replay) and the window | none of its own | no | theft if its hash or nonce were wrong, as for sessions today | keep; the relayer calls `handleOps` itself |
| MamoruActionPolicyV4, GasPolicyV2, V4Table, V4Helper, RemoteInit, MigrationCheck | engine policy (spec 010) | bounded by I1–I9 | no | bounded loss per spec 010's threat model | keep |
| MamoruActionPolicy V1–V3, PauseGate (Base), V2/V3 and GasPolicy v1 (Monad) | older engine generations | inside the sessions that still name them | no | as in their specs, while a live session names them | retire: each goes when the last session naming it is removed (T9 lists them) |
| CCTP V2 TokenMessenger and MessageTransmitter | bridging between the account's Safes | none | yes, by Circle | freeze; issuer risk accepted (spec 009 WLK-06) | keep |
| Pimlico ERC-20 paymaster | gas for the Ethereum bridge-out userOp only | a token allowance for gas | operator-controlled | liveness, at most the allowance | keep, bounded |
| **Safe7579MultiChainValidator (new)** | one approval for one operation per chain; a port of Candide's `Safe4337MultiChainSignatureModule` (LGPL-3.0-only, commit `81b732f`, Nethermind NM-0874) | full: whatever it accepts, Safe7579 executes | no | **theft on every account at once if its checks are wrong** | add, with the reviews in tasks T7 and an external audit before mainnet; the original's audit does not cover the port |

Shared by every account and with no public audit matched to its deployed code: the V4 stack (reviewed in house, spec
010 T5) and the new validator. T0 matched Safe7579, SmartSession, OwnableValidator, the shared signer and the recovery
module to audited commits (rows above; method and commits in `results/t0-read-only.md`). The validator is the one this
spec adds, so it is small on purpose: 4.4 KB, one entry point, `revokeAll` and its check, one epoch and one
count per account as storage, and an external audit before mainnet.

## Off chain

| Piece | Role | Worst failure | Verdict |
|---|---|---|---|
| Operator bundler and relayer (self-hosted) | submits userOps and owner transactions | liveness; it holds gas, never user funds | keep; anyone can submit a signed operation (OA-22) |
| RPC providers (per-chain env, trusted and fallback lists) | reads and simulation | a lying RPC shows a wrong owner state | keep; an operation built on a lie fails on chain or does what its leaf says, which two sides rebuilt (OA-32) |
| Circle Iris API | CCTP attestations | liveness of bridges and readiness | keep |
| WalletConnect / Reown (`@walletconnect/ethereum-provider` 2.26.0) | wallet owners | liveness and metadata privacy; it cannot sign | keep |
| Cloudflare Worker and D1 | app, operation record | a compromised front can ask the owner to sign a harmful operation | keep; mitigations in threats.md (rebuild before signing, export for walkaway) |
| Passkey providers (iCloud Keychain, Google Password Manager, password managers, security keys) | hold the user's keys | a synced provider account is one compromise domain for every key it holds | keep; OA-15 and the two-method rule |

## JavaScript

The account path is hand-written on purpose: no `permissionless`, no `@rhinestone/*`, no Safe SDK, no WebAuthn
library, no bundler SDK. Passkeys use `navigator.credentials` directly; WebAuthn encoding is in
`packages/account/live/index.ts`.

| Package | Version | Use | Verdict |
|---|---|---|---|
| viem | 2.56.9 | everything on chain | keep |
| ox | 0.14.45 | pulled by viem, never imported | nothing to do |
| @walletconnect/ethereum-provider | 2.26.0 | wallet owners, Base only (`optionalChains: [BASE]`) | keep; OA-21 needs no chain switch because the domain has no chain id |
| @reown/appkit* | 1.8.19 | pulled by WalletConnect | nothing to do |
| @safe-global/safe-apps-* | 0.18.6 / 9.1.0 | pulled by a wallet dependency, never imported | T9 finds which package pulls it and whether that can go |
| @noble/curves 1.9.1, @noble/hashes 1.8.0 | | the recovery file | keep |

Adding the validator adds no JavaScript dependency. Its typed data is built with viem's `hashTypedData`.

## What we do not take

| Candidate | Why not now |
|---|---|
| Candide's multichain module as is | it wants the fallback-handler slot that Safe7579 holds; we port its check into a validator |
| r1's closed-list module (`MamoruOwnerOps`) | a target of 12 KB against 4.1, its own nonce and execution, and its list held "add an owner", which is already full control (spec, "What r2 replaces") |
| SmartSession ENABLE across chains | Safe7579's owner path wraps the hash in a SafeMessage bound to the chain; production keeps no ENABLE signatures (`no-enable-mode.test.ts`) |
| A validator that signs ENABLE payloads (ERC-1271) | a general message signer for the account; ours refuses every message (OA-33) and carries the enable as a call |
| Coinbase-style replay in order without a chain id | a replay by index removed a different owner on another chain (Code4rena 2024 H-01) |
| Rhinestone orchestrator, Biconomy MEE, ZeroDev | hosted coordination or another account type in the signing path |
| NEAR Intents, resource locks | spec.md, "Intents" |
| Keystore rollups (L1SLOAD, Keyspace) | Monad has no L1 state to read; no production setup covers the three chains |
