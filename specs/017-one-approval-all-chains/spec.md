# 017: One approval per owner operation, on every chain of the account

Ticket: otto/mamoru#598 (milestone "One authorization"). Related: #604 (approvals cut without new contracts), #116
(session grants inside the Safe setup, one ceremony at sign-up), #494 (owner set consistent across chains), #498
(audit gate for owner changes), #508 (owner-move of V4 remotes), #496 (second passkey), #512 (recovery module), #333
and #361 (one approval in the UI), spec 010 (V4, invariant I4), spec 014 (two-step owner flow).
Status: draft r1, 18 Dec 2026. Fork spike not run yet (tasks T1 to T3).

Files: this spec, [`plan.md`](plan.md) (how, and what changes in today's code), [`dependencies.md`](dependencies.md)
(what we depend on, and the risk each piece carries), [`threats.md`](threats.md), [`scenarios.md`](scenarios.md),
[`tasks.md`](tasks.md).

## Problem

An owner operation costs one approval per chain where the account has a Safe. A passkey assertion or a wallet
signature authorizes a Safe transaction hash or a SafeMessage, and both are EIP-712 hashes whose domain holds the chain
id and the Safe address (spec 010, "Limit"). Every chain added to the product adds one more prompt to every owner
operation.

Read in code at origin/main `f467357b` (threshold 1). F is the number of follower Safes: the Ethereum sibling once
deployed, and a design-C Monad Safe. A V4 Monad remote is not a follower: it follows owner changes with no prompt, by
bringing its money home and registering a new remote (`apps/mamoru-operator/src/owner-move.ts`).

| Owner operation | Prompts today | Code |
|---|---|---|
| Sign-up | 3: `create`, a possession assertion, the activation (4 with the second method) | `routes/onboarding.tsx:151-195` |
| Add a passkey or security key | 3 on Base (`create`, the new key's proof, the approval) + F | `web/lib/account-security.ts:185-264` |
| Add a wallet | wallet connect + one wallet signature + 1 on Base + F | `web/lib/backup-owner.ts` |
| Remove a signer | 1 on Base + F | `web/lib/signers.ts:47-54` |
| Start the engine | 1; 2 with the Ethereum sibling | `web/lib/one-approval.ts:45-143` |
| Stop the engine | 1, **Base only** (finding 1) | `home.tsx:1433`, `packages/account/stop/index.ts` |
| Add the recovery file, cancel a recovery | 1, Base only | `web/lib/guardian.ts:69-99` |
| Leave Monad | 2, or 3 with the sale | `web/lib/leave-monad.ts:80-170` |
| Withdraw | 1, from Base | `home.tsx:1254` |

Every prompt signs one Safe transaction hash; no code signs a SafeMessage or an owner userOp. Each new chain adds one
follower Safe, so one more prompt to every owner operation.

## Decision

**One sentence:** the owner approves one operation once; on each listed chain an immutable Mamoru module checks that
approval against that Safe's own owners and then runs only a fixed list of owner calls.

- The approval is an EIP-712 signature over a domain without a chain id. The message lists one leg per chain (chain id,
  Safe, module nonce). Each chain runs only its own leg.
- The module verifies with `Safe.checkSignatures`, the Safe's own owner check. Passkeys, security keys, wallets and any
  threshold work as they do today. No second owner registry.
- The module is a Safe module beside Safe7579. Safe7579 stays the fallback handler and keeps running sessions and the
  ordinary owner path. Nothing in the Safe7579 or SmartSession setup changes (closed decision of the constitution).
- Anyone may submit a leg. The Mamoru relayer does it by default and pays the gas; the owner can do it from any wallet
  when Mamoru is down.
- The module never moves tokens or native value. Withdrawals stay ordinary Safe transactions.

Prior art: Candide's `Safe4337MultiChainSignatureModule` (one root signature checked by `checkSignatures` over a domain
without a chain id) and Coinbase Smart Wallet's allowlisted owner calls. We take the signing idea, not the contract:
Candide's contract wants the fallback-handler slot, which Safe7579 holds.

### Target approvals

| Owner operation | Today | Target | Note |
|---|---:|---:|---|
| Sign-up | 3 | 2 | the activation assertion also proves possession (#604); one ceremony stays the #116 experiment |
| Add a passkey or security key | 3 + F | 3 | `create`, the new key's proof, one approval |
| Add a wallet | 2W + 1 + F | 2W + 1 | wallet connect and proof, then one approval |
| Remove a signer, change threshold | 1 + F | 1 | |
| Start, or adopt a new policy version | 1 + F | 1 | |
| Stop everywhere | 1, incomplete | 1 + R, complete | every chain (OA-13, OA-29) |
| Add or remove the recovery file | 1, Base only | 1, every chain | |
| Cancel a recovery that waits | 1, Base only | 1, every chain | |
| Leave a network | 2–3 | 1, or 0 | 0 when it only brings money home under the existing session |
| Withdraw | 1 | 1 | the engine first brings money home, no approval |

F no longer appears in the target column. R is the number of V4 remotes with a session: a V4 remote never carries the
module (plan, "V4 and owner changes"), so stopping it stays one owner transaction until the next policy version. Each
extra signer of a higher threshold adds one approval per operation, never per chain.

## Findings outside the module

Read while counting. They stand on their own and get their own tickets; this spec only makes them cheaper to fix.

1. **Stop reaches Base only.** No code removes the session of the Ethereum sibling or of the Monad remote when the
   home account stops (#604 item 6 confirmed; #320 carries the spec 010 task). Spec 010's "Stop means every chain"
   and its read-back rule have no code yet. Until the module ships, Stop must prepare one leg per chain, one prompt each.
2. **Recovery runs on Base only.** The app's recovery routes and the cancel pin Base. Whether the Ethereum sibling or
   a design-C Safe keeps the old owners after a recovery is not confirmed in code. A V4 remote follows through
   owner-move. The guardian of a V4 remote has Worker routes but no client.
3. **Adopting V4 has no screen** (`migrate-v4` exists in the operator and the Worker; #333), and there is no code to
   adopt a later V4 version on every chain.
4. **The contract tests are not in CI** (`.github/workflows/ci.yml` builds `sim-reader` only).

## Requirements

### Authorization

- **OA-01** One signed authorization covers every leg of one operation. The number of prompts never depends on the
  number of chains.
- **OA-02** The module checks owners with `Safe.checkSignatures(digest, preimage, signatures)` on the Safe named by
  the leg.
- **OA-02a** Only the first `threshold` 65-byte signature slots are read for their `v`: 0 (a contract owner: the shared
  signer or a passkey signer) or 27/28 (a wallet over the typed data). Approved hashes (`v` 1), `eth_sign` (`v` above
  30) and every other value are refused. The bytes after the slots are contract-signature payloads and are not read
  as slots.
- **OA-03** The EIP-712 domain is `name` "Mamoru Owner Ops", `version` "1" and `verifyingContract` (the module), with no
  `chainId`, in both the domain object and the `EIP712Domain` type. Legs are sorted by chain id with no duplicates. A
  leg runs only where `block.chainid` and the Safe match it.
- **OA-04** The operation names the owner state it starts from, with V4's `ownersHash` formula (owners in `getOwners()`
  order, threshold, and the shared signer's x, y and verifiers while it is an owner). A leg runs only if the Safe's
  current owner state hashes to it.
- **OA-04a** Every leg starts from the same owner state, so an owner operation leaves the same owners, in the same
  order, on every chain. A Safe whose owners differ gets a per-chain fix before it joins an operation.
- **OA-04b** Any owner change by any path (a Safe transaction, a recovery) voids every authorization signed before it.
- **OA-05** The operation's typed arguments are the same on every leg. A leg holds only chain id, Safe, module nonce
  and the engine fields; `prevOwner` and `prevGuardian` are found on chain.
- **OA-05a** Every field a kind does not use must be zero or empty, or the leg is refused.
- **OA-06** The Worker sets `issuedAt` 60 seconds in the past and `validUntil` one hour later. The module refuses
  `validUntil < issuedAt`, a window over 24 hours, `issuedAt` in the future and `validUntil` in the past.
- **OA-07** A leg consumes the Safe's module nonce before any call; any failure reverts the whole leg, nonce included.
- **OA-08** The Safe itself can raise its module nonce, which voids every pending authorization on that chain.
- **OA-23** After its calls, a leg reads back what its kind changed: owners and threshold, guardians and guardian
  threshold, that no recovery waits, or the live session ids.
- **OA-24** `execute` cannot be re-entered, so a policy contract or a Safe guard called during a leg cannot start
  another leg.

### What the module may do

- **OA-09** Only these operations, named by a string from a closed list in the typed data and built by the module from
  typed arguments, never from calldata the signer or the submitter passes:
  - add an owner with a threshold;
  - remove an owner with a threshold;
  - swap an owner;
  - change the threshold;
  - add a guardian with a guardian threshold, enabling the pinned recovery module first when it is not enabled;
  - remove a guardian with a guardian threshold (0 only for the last guardian);
  - cancel a recovery, on the chains where one waits (a leg where none waits succeeds with no call);
  - set the engine (OA-12, OA-25);
  - stop the engine (OA-13).
- **OA-10** Calls go out as `CALL` with zero value through `execTransactionFromModule`. Never `DELEGATECALL`. Targets
  are only: the Safe itself (the owner functions above and `enableModule` of the pinned recovery module), the pinned
  SmartSession, the pinned ERC-7484 registry (OA-27) and the pinned recovery module.
- **OA-11** The module has no owner, admin, pause or upgrade. It is deployed with CREATE2 through the canonical
  deterministic deployer (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) with chain-independent init code, so one
  address means one code on Base, Monad and Ethereum.

### Engine operations

- **OA-12** Set engine leaves exactly the listed sessions live on that chain: every session live before the leg
  (SmartSession `getPermissionIDs`) has its ENABLE signatures revoked and is removed, in the same leg as the enable.
- **OA-25** The engine fields are typed in the signed message: the session keys and the policy contracts of every
  session to enable, and the hash of their canonical `abi.encode`.
- **OA-25a** The module refuses a session that is not the pinned OwnableValidator with exactly one signer from the
  signed keys and threshold 1, that names a policy outside the signed list in any of its policy arrays, or whose id is
  live before the leg or repeated in the same leg. A new session therefore always has a fresh salt.
- **OA-27** Set engine's registry calls are the Safe's self-attestation only: `trustAttesters(1, [the Safe])`, and
  `attest` for each listed policy and for the pinned OwnableValidator (module type 7) that has no live attestation by
  the Safe, with `data` set to the operation's digest. They replace any trust in another attester. Live means attested
  and not revoked; the registry refuses a second live attestation of a module by the same attester whatever its data
  (`AlreadyAttested`). After the trust change, every listed policy and the validator with type 7 must pass the
  registry's check for the Safe, or the leg reverts.
- **OA-13** Stop revokes ENABLE signatures and removes every live session in one leg, on every chain where the
  account has a session.
- **OA-29** A Safe without the module (a V4 remote) is stopped by its own owner transaction, listed on the same screen.
- **OA-30** The operator pauses the account as soon as a Stop authorization arrives.
- **OA-31** The app reports the account stopped only when every chain reads back no live session (spec 010).
- **OA-28** A Stop sent as an ordinary Safe transaction (today's path, or by the owner with Mamoru off) also raises
  the module nonce, so no pending set-engine authorization can start the engine again.

### Signers

- **OA-14** A second passkey or a security key is a `SafeWebAuthnSignerFactory` signer. Its address depends only on
  the key, the verifiers and the factory, so it is the same on every chain once the factory and its singleton match.
  The relayer deploys the signer on each chain (permissionless) before the add leg runs.
- **OA-15** The app refuses a key that is already an owner, under either signer kind. The two-method rule counts
  distinct keys, not owner addresses.
- **OA-16** Replacing the first passkey adds a factory signer and removes the shared signer. The module never
  reconfigures the shared signer, because that takes a `DELEGATECALL`. The shared signer's stored key stays in the
  Safe's storage, but `ownersHash` reads it only while the shared signer is an owner (`MamoruActionPolicyV4.sol:642`),
  so it leaves no trace in the owner state.

### Operation record and chains

- **OA-17** The app prepares at most one owner operation per account at a time, except Stop, which supersedes a
  pending one; it stores the signed bytes, the digest and every leg before any submission (constitution XI). Each leg
  goes `authorized` → `submitted` → `confirmed` → `verified`, or `expired`, or `failed` with proof. The user sees one
  result. It reads "done" only when every leg is verified.
- **OA-18** A removed signer is not reported removed while it still owns any Safe of the account, empty siblings
  included; only a drained V4 remote that owner-move has replaced is excluded.
- **OA-19** After an owner operation is verified on every chain, readiness is restored with no approval: a sibling
  gets a new `announceReady`; a V4 remote is renewed by owner-move, as today (plan, "V4 and owner changes").
- **OA-20** New accounts get the module in their Safe setup. An existing account enables it once per chain, in the next
  owner transaction it signs there anyway, or in a migration step of its own.

### Wallets and walkaway

- **OA-21** A wallet owner signs the same typed data, whatever chain it is connected to.
- **OA-22** Walkaway (constitution X): the app exports a signed authorization as a file holding, per leg, the target,
  the calldata and the chain. Anyone can submit it with any wallet, `cast`, or a self-contained HTML page kept in the
  repo and opened locally, with Mamoru, the Worker and the operator off.

## Out of scope

- Moving money. Withdrawals stay one Safe transaction on the chain that holds the money.
- Spending permissions to an external address with no approval.
- One ceremony at sign-up (#116). This spec keeps the module ready for it: the module goes into the setup of new
  accounts.
- Email as a signer, keystore rollups, EIP-7702.
- Intents (next section).

## Intents (NEAR Intents, ERC-7683, resource locks)

They do not solve this problem, and they do not enter the account.

- An intent system moves value: a user signs an outcome, solvers compete to fill it, a settlement contract checks the
  fill. Changing owners or sessions has no value to fill and nothing to compete for. The executor here is any relayer,
  and the check is the Safe's own.
- NEAR Intents holds the assets in its Verifier contract on NEAR and controls keys on other chains through an MPC
  network. Using it for the account would move custody out of the Safe (constitution I).
- Resource-lock accounts (The Compact, Rhinestone's Omni Account) add a hook to the account and an off-chain
  orchestrator that tracks locks. Constitution IX already says there is no intent channel to the Orchestrator, and the
  hook would sit beside V4 on the same funds.
- ERC-7683 orders already reach the product as a route to move money (Across `depositV3`, constitution XIX). That is
  where intents belong: a route for money, chosen by cost, never an authority over the Safe.
- What we take from them: sign the outcome as typed data, let anyone execute, check the result on chain (OA-07), and
  track each leg until it is verified (OA-17).

## Open questions

1. Answered by T1 on forks of the three chains (`results/t1-owner-check.md`): the Safe hands contract owners the
   preimage and EOAs the digest, the passkey signers verify over `keccak256(preimage)`, so the WebAuthn challenge is the
   digest. A challenge over the same struct with a chain id in the domain, or over the struct hash alone, is refused
   (GS024). The module must pass a preimage whose hash is the digest it gives the Safe; Safe 1.4.1 does not compare
   them.
2. Coinbase Wallet with a domain without `chainId`: untested. Until T5 passes, a wallet owner on Coinbase Wallet falls
   back to today's per-chain Safe transactions.
3. The next policy version and V4 remotes: does it fix the remote's identity at registration, or do new chains get
   siblings only? Plan, "V4 and owner changes", recommends siblings; it is a decision for the owner of the product.
