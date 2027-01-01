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
- **T2 Validator on forks.** Done: `results/t2-validator-forks.md`. OA-01 to OA-08, OA-11, OA-13, OA-20, OA-33, OA-34, OA-37.
  `contracts/owner-ops/src/Safe7579MultiChainValidator.sol`, its fork tests on the three chains, how an approval ends, and the ERC-7562 trace.
  It replaces r1's `MamoruOwnerOps`, which is not written. Left for T2b: the CREATE2 deploy script with an `EXPECTED`
  address check and a pinned build. Must not: add storage beyond the epoch and the count, an owner or a pause to the
  validator, or deploy it.
- **T3 Set engine and recovery through an approval, on forks.** OA-04b, OA-12, OA-13, OA-27, OA-28. OAS-13d, OAS-24, OAS-25, OAS-25c,
  OAS-26, OAS-26c. Today's Start, Stop and cancel-recovery batches as an operation's calls, with a real V4 session and a
  signed, unsent ENABLE payload. T2 covers removing one session only. Must not: change V4. Accepted when the fork tests show:
  - an ordinary Stop that also removes the session ids of a pending set-engine leaves no live session, both when that leg
    landed just before it and when it never landed (OA-28, OAS-26c);
  - a cancel leg validated before a finalize and run after it, in one bundle, changes nothing, because its calls revert once no
    request exists in the deployed recovery module (OA-04b, OAS-13d).

## Product

- **T4 Account package.** OA-03 to OA-06, OA-08a, OA-22, OA-32, OA-38. OAS-48. `packages/account/owner-ops`: leaves, tree, typed data,
  digest, the batch with its first call, the gas of the first epoch write, export format, and parity tests against Solidity. Must not: import any new dependency.
- **T4b Install.** OA-20, OA-35, OA-39. OAS-44, OAS-45. The batch for existing accounts and the setup contract for new ones, with the
  registry, attesters and threshold compared before and after, and the address of a new account computed and checked on forks. Must not: change the address or setup of an existing account.
  Accepted when the batch has `revokeAll` first, as a `CALL` (OA-35).
- **T5 Wallet checks.** OA-21. OAS-80, OAS-81, recorded in `results/`. Must not: enable wallet owners on the validator
  before MetaMask and Rabby pass; Coinbase Wallet stays on per-chain transactions until it passes.
- **T6 App, Worker and operator.** OA-04b, OA-15, OA-17 to OA-20, OA-28 to OA-31, OA-35, OA-36, OA-38, OA-39. OAS-13 to
  OAS-13c, OAS-26b, OAS-40 to OAS-47, OAS-49, OAS-50. The owner-operation
  flow, the D1 tables, `checkOwnerOp`, per-chain leg submission and verification, Stop on every chain (legs and
  per-chain transactions for V4 remotes), `revokeAll` in every ordinary Stop, owner change, install and uninstall, in the first
  owner transaction of an account made without an approval and in the first one after a recovery, and the Worker's refusal of
  one without it (OA-35) or of an operation without its first call (OA-38), the handling of legs that others land or spend
  (OA-36), the runbook line for a front compromise (plan, "Flow"), a monitor of `ApprovalsRevoked`, export and
  `scripts/walkaway/owner-ops-submit.html`, which build the same calls, the sibling rule for changed owners, and `optionalChains` widened to the
  account's chains for the per-chain fallback. Behind an `/ops` flag, off by default. New screens or copy need the owner's and the product lead's OK before
  merge. Must not: remove today's per-chain flows (they stay the fallback, OA-20), or enable the flag for any account. Accepted when:
  - with a recovery waiting on one chain, the Worker refuses to prepare, and to store, any approval on any chain but the
    cancel, and the app does not ask; a Stop goes by ordinary transactions (OA-04b, OAS-13b, OAS-13c);
  - the recovery delay is read on each chain and an account whose delay is not longer than `MAX_WINDOW` gets no approvals
    (OA-04b, OAS-13b);
  - the first owner transaction after a recovery, the hand-over, calls `revokeAll` first (OA-04b);
  - `checkBuilt` refuses the validator as a target of a session or a policy, and an account with a module that is not on the
    app's list gets no approvals (OA-39, OAS-49);
  - an account made without an approval gets money only after its first `revokeAll`, with the EntryPoint's nonce for the
    validator at 0 and a read-back of its owners, modules, validators and fallback handler (OA-35, OAS-50).
- **T7 Review and audit.** Two independent reviews of T2, T3 and T4b at the high-stakes level, then an external audit of
  the validator and the setup contract before any mainnet deploy. Candide's audit covers the original, not this port. Must not: deploy before the audit report and the owner's GO.

## Debt and hygiene (independent of the validator)

- **T8 CI runs contract tests.** Foundry unit tests of `contracts/action-policy`, `contracts/v4-policy` and
  `contracts/owner-ops` in `.github/workflows/ci.yml`; fork tests on a pinned block. Must not: need a secret RPC.
- **T9 Inventory to retire.** Which live sessions still name MamoruActionPolicy V1–V3, the PauseGate, GasPolicy v1 and
  the policy generations in `packages/policy/src`; which package pulls `@safe-global/safe-apps-*`. Output: a list
  with the last session per generation. Must not: remove anything that a live session names.
- **T10 One source for constants.** `ACCOUNT_STACK`, `IRIS_API`, `TOKEN_MESSENGER_V2`, the signer factory and the
  per-chain addresses of `one-auth/batch.ts` read from `packages/registry`. Must not: change any address.

## Findings (own tickets, not this spec)

- Stop on every chain before the validator (spec finding 1): one leg per chain, one prompt each, read-back rule.
- Recovery on every chain (finding 2).
- A screen for adopting V4 and later versions (finding 3).
