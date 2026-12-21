# 017 T1: owner check on forks

`contracts/owner-ops/test/OwnerCheckFork.t.sol`, 21 December 2026. Forks of Base (block 73,305,000), Monad
(132,713,000) and Ethereum (26,678,000) in one test process, Foundry 1.7.1 (`nix shell nixpkgs#foundry`; Foundry 1.10
refuses a Monad fork next to an Ethereum one). Anvil semantics, never a live chain. 10 tests, 10 pass.

## Fixture

- `OwnerCheckProbe` stands in for the module: CREATE2 through the canonical deployer, so the same address on every fork;
  EIP-712 domain `("Mamoru Owner Ops", "1", verifyingContract)` with no chain id; reads `v` only in the first
  `threshold` 65-byte slots and accepts 0, 27 or 28; then `Safe.checkSignatures(keccak256(preimage), preimage, sigs)`.
  Its typed struct is a stand-in; T2 has the real `OwnerOp`.
- A Safe 1.4.1 (SafeL2 and SafeProxyFactory at their pinned addresses) created with the same initializer and salt on
  each fork: the same address on all three. Owners: an EOA, the deployed SafeWebAuthnSharedSigner configured with a
  passkey (verifiers: precompile `0x100`, then the pinned P256Verifier), and a SafeWebAuthnSignerFactory signer with
  another passkey. Keys are derived from fixed strings in the test.
- The factory has no code on Monad mainnet (T0). On the Monad fork the test replays its canonical creation calldata
  from `packages/scenarios/monad/webauthn-factory.json` through the canonical deployer: same address, Base's code hash,
  same signer address for the same key.

## Results

| Test | What it shows | Scenarios |
|---|---|---|
| `test_sharedSignerPasskey_oneDigestEveryChain` | one WebAuthn assertion whose challenge is the digest passes on the three forks; the digest is the same on all | OAS-01 |
| `test_sharedSignerPasskey_challengeMustBeTheDigest` | a challenge over the same struct with a chain id in the domain, or over the struct hash alone: GS024 | open question 1 |
| `test_factorySigner_everyChain` | the factory signer passes on the three forks (Monad after the replay); an assertion by another key: GS024 | OAS-23 (fork part) |
| `test_eoa_everyChain` | an EOA signature over the digest passes on the three | OAS-02 (contract side) |
| `test_thresholdTwo` | threshold 2: one signature refused; passkey and EOA pass; two slots of one owner: GS026 | OAS-03 |
| `test_vOne_approvedHash_refused` | after `approveHash`, a `v` 1 slot passes `Safe.checkSignatures` called directly and is refused by the probe | OAS-10 |
| `test_vOther_refused` | `v` 2, 26, 29, 31, 32: refused | OAS-10 |
| `test_unreadSlot_ignored` | threshold 1, a fake second slot with `v` 1 before the contract signature's data: passes | OAS-10b |
| `test_registry_attestAgain` | the registry refuses a second live attestation by the same attester (`AlreadyAttested`, any data); after a revoke, the same data in the same block fails, the same data one second later or other data is written | OA-27 |
| `test_registry_selfTrustNeedsValidatorType7` | with trust in the Safe only, `checkForAccount(safe, OwnableValidator, 7)` fails until the Safe attests the validator with module type 7; an attestation without types passes only the policy-style check | OA-27 |

## Answers

1. **The challenge is the digest.** Safe 1.4.1 gives contract owners the preimage (`isValidSignature(bytes, bytes)`)
   and EOAs the digest. Both passkey signers hash the preimage, so the challenge is `keccak256(preimage)`. The Safe does
   not check that the preimage hashes to the digest: the module builds both itself and must keep them equal.
2. **`attest` on a record the Safe already attested** reverts with `AlreadyAttested` while the record is live, whatever
   the data; the module must skip live records. After a revoke, the registry writes the data with SSTORE2 under the
   salt `keccak256(attester, module, block.timestamp, block.chainid)`: the same data in the same block collides, and
   the failed CREATE2 burns all the gas it is given (the test caps it). The operation's digest as `data` never repeats.
3. **The session validator needs its own self-attestation.** SmartSession's owner `enableSessions` runs with the
   registry check on: every policy through `checkForAccount(account, policy)` and the session validator through
   `checkForAccount(account, validator, 7)`. Today the Rhinestone attester covers the validator. Once OA-27 leaves only
   the Safe, set engine must also attest the pinned OwnableValidator with module type 7. Spec OA-27, plan and OAS-25c
   now say so.
4. **Set engine against `MamoruMigrationCheck.assertMigrated`** (read, not run): `assertMigrated` checks that
   SmartSession's own list of live ids is exactly `keep`, that each kept id is enabled, and that every old id's ENABLE
   nonce moved past the value read off chain. The module's postcondition (plan, "set engine") is the same with `keep`
   = the enabled ids and `old` = SmartSession's list before the leg, read in the same call, so it does not depend on an
   inventory. Neither can kill an ENABLE payload signed for an id that was never enabled: SmartSession keys the nonce
   by permission id. Production signs none (`no-enable-mode.test.ts`); T3 keeps OAS-26 to the payload of a live id.

## Not covered

- Gas: on these forks `0x100` answered empty (Foundry 1.7.1, `evm_version = cancun`) and each passkey check ran the
  P256Verifier fallback (about 333,000 gas, read from the trace); on chain the precompile answers (T0), so fork gas is
  not the chain's (OAS-63 stays open).
- The real `OwnerOp` struct, legs and nonce (T2), set engine and Stop with live sessions (T3), wallets (T5).
