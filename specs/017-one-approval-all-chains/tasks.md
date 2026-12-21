# 017: Tasks

In order. Each task cites requirements, names the scenarios that accept it and says what it must not do. None deploys
to mainnet, opens the funds gate or touches the live operator. Review of this spec and of T1–T7: one independent
reviewer per round, recorded with `bun run verdict`.

## Before the spike

- **T0 Read-only checks** (live RPC, no writes). OAS-60, OAS-61, OAS-62, OAS-64.
  - P-256 vectors on `0x100` on the three chains; the Monad activation block.
  - `SafeWebAuthnSignerFactory` on Ethereum: deployed or not; `SINGLETON()`, runtime code hash and `getSigner` equal
    on the three chains. Pin it in `packages/registry` where it is deployed (moved to T10: a code change). Result: Ethereum has Base's code; Monad
    mainnet has no code at its address. The contingency is the replay through the canonical deployer planned in
    `packages/scenarios/monad/webauthn-factory.ts`, done later by the coordinator, never by this task.
  - `P256Verifier`, the recovery module (and its 7-day delay) and the canonical deployer: same address and code on the
    three chains.
  - Runtime code hashes of Safe7579, SmartSession, the shared signer and the recovery module against the pinned ones,
    and against the audited releases (record which audit covers which hash, or "none found").
  - Which live Safes still trust the Rhinestone attester. Result: all of them by construction (`registryTrustCalls`).
  - Must not: write to any chain, or pin anything not read on chain.

## Spike (forks only)

- **T1 Owner check on forks.** OA-02, OA-03, OA-04, OA-14, OA-16. OAS-01, OAS-02, OAS-03, OAS-10, OAS-21, OAS-23.
  A Foundry test with three forks that calls `checkSignatures` over a typed digest with no chain id, from a test
  module, with the deployed shared signer, a factory signer and an EOA. Proves the challenge equals the digest
  (spec open question 1), how the registry answers `attest` for a record the Safe already attested, and that the
  module's set-engine postcondition covers what `MamoruMigrationCheck.assertMigrated` checks.
  Must not: add the module to any package outside `contracts/owner-ops/test`.
- **T2 Module.** OA-01 to OA-13, OA-23 to OA-28. OAS-04 to OAS-16, OAS-20 to OAS-29. `contracts/owner-ops/src/MamoruOwnerOps.sol`
  and its unit and fork tests. Under 12 KB runtime; CREATE2 deploy script with chain-independent init code and an
  `EXPECTED` address check. Must not: add an owner, admin, pause, upgrade or any call target outside OA-10.
- **T3 Stop and set engine on forks.** OA-12, OA-13, OA-25, OA-25a, OA-27, OA-28. OAS-25 to OAS-25c, OAS-26,
  OAS-26c, OAS-26d. With a real V4 session and a signed, unsent
  ENABLE payload. Must not: change V4.

## Product

- **T4 Account package.** OA-03 to OA-06, OA-22. OAS-48. `packages/account/owner-ops`: typed data, digest, legs,
  export format, and parity tests against Solidity. Must not: import any new dependency.
- **T5 Wallet checks.** OA-21. OAS-80, OAS-81, recorded in `results/`. Must not: enable wallet owners on the module
  before MetaMask and Rabby pass; Coinbase Wallet stays on per-chain transactions until it passes.
- **T6 App, Worker and operator.** OA-15, OA-17 to OA-20, OA-28 to OA-31. OAS-26b, OAS-40 to OAS-47. The owner-operation
  flow, the D1 tables, `checkOwnerOp`, per-chain leg submission and verification, Stop on every chain (module legs and
  per-chain transactions for V4 remotes), the module nonce in every ordinary Stop, export and
  `scripts/walkaway/owner-ops-submit.html`, the sibling rule for changed owners, and `optionalChains` widened to the
  account's chains for the per-chain fallback. Behind an `/ops` flag, off by default. New screens or copy need the owner's and the product lead's OK before
  merge. Must not: remove today's per-chain flows (they stay the fallback, OA-20), or enable the flag for any account.
- **T7 Review and audit.** Two independent reviews of T2 and T3 at the high-stakes level, then an external audit of
  the module before any mainnet deploy. Must not: deploy before the audit report and the owner's GO.

## Debt and hygiene (independent of the module)

- **T8 CI runs contract tests.** Foundry unit tests of `contracts/action-policy`, `contracts/v4-policy` and
  `contracts/owner-ops` in `.github/workflows/ci.yml`; fork tests on a pinned block. Must not: need a secret RPC.
- **T9 Inventory to retire.** Which live sessions still name MamoruActionPolicy V1–V3, the PauseGate, GasPolicy v1 and
  the policy generations in `packages/policy/src`; which package pulls `@safe-global/safe-apps-*`. Output: a list
  with the last session per generation. Must not: remove anything that a live session names.
- **T10 One source for constants.** `ACCOUNT_STACK`, `IRIS_API`, `TOKEN_MESSENGER_V2`, the signer factory and the
  per-chain addresses of `one-auth/batch.ts` read from `packages/registry`. Must not: change any address.

## Findings (own tickets, not this spec)

- Stop on every chain before the module (spec finding 1): one leg per chain, one prompt each, read-back rule.
- Recovery on every chain (finding 2).
- A screen for adopting V4 and later versions (finding 3).
