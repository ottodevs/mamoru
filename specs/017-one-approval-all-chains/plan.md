# 017: Plan

How the module, the app and the operator implement [`spec.md`](spec.md), and what changes in today's code.

## Architecture

```text
owner ──one approval──▶ app (Worker rebuilds the operation, stores it: OA-17)
                          │
                          ├── leg Base     ──▶ relayer ──▶ MamoruOwnerOps ──▶ Safe.checkSignatures ──▶ Safe calls
                          ├── leg Ethereum ──▶ relayer ──▶ MamoruOwnerOps ──▶ Safe.checkSignatures ──▶ Safe calls
                          └── leg Monad    ──▶ relayer ──▶ MamoruOwnerOps ──▶ Safe.checkSignatures ──▶ Safe calls
```

What changes in the account: one more enabled Safe module. Safe7579 stays the fallback handler and keeps its module
slot; SmartSession, the shared signer, the recovery module and V4 stay as they are.

What changes in the product: owner operations stop being N Safe transactions and become one operation with N legs. The
two-step owner flow of spec 014 (`WhatsNew` steps, `RemotePeer.migrateV4`, `checkBuilt`) is the pattern this
generalizes: the Worker builds, the owner approves, each chain's operator submits, the app follows each leg.

## The module

`contracts/owner-ops/src/MamoruOwnerOps.sol`. Solidity 0.8.28, no constructor arguments, CREATE2 through the canonical
deterministic deployer, constants for the pinned addresses (SmartSession, ModuleRegistry, the shared signer, the
recovery module), the same way `MamoruRemoteSafe.sol` pins the Safe stack. The constants are the same on the three
chains (dependencies, OAS-62), so the code is too.

### Signed message

```text
EIP712Domain(string name,string version,address verifyingContract)       // "Mamoru Owner Ops", "1"; no chainId
OwnerOp(string action,address subject,address other,uint256 threshold,bytes32 ownersHash,
        uint48 issuedAt,uint48 validUntil,Leg[] legs)
Leg(uint256 chainId,address safe,uint256 nonce,Engine engine)
Engine(address[] sessionKeys,address[] policies,bytes32 sessionsHash)
```

| `action` | `subject` | `other` | `threshold` | `engine` |
|---|---|---|---|---|
| "add owner" | new owner | 0 | resulting threshold | empty |
| "remove owner" | owner removed | 0 | resulting threshold | empty |
| "swap owner" | new owner | old owner | 0 | empty |
| "change threshold" | 0 | 0 | new threshold | empty |
| "add guardian" | guardian | 0 | resulting guardian threshold | empty |
| "remove guardian" | guardian | 0 | resulting guardian threshold (0 only for the last) | empty |
| "cancel recovery" | 0 | 0 | 0 | empty |
| "set engine" | 0 | 0 | 0 | session keys, policies, hash of `abi.encode(Session[])` |
| "stop engine" | 0 | 0 | 0 | empty |

- `action` is a string so a wallet shows it; the module refuses any string outside the table (OA-09).
- Unused fields are zero or empty, or the leg is refused (OA-05a).
- `ownersHash` is V4's formula (`MamoruRemoteSafe.ownersHash`), so a converged account also passes V4's readiness.
- `issuedAt` and `validUntil`: OA-06. The window bounds the authorization's width, not how long ago it was signed: a
  compromised front can still post-date both (threats.md).
- `Engine` puts what a wallet owner needs to see in typed fields: which keys get a session and which policy
  contracts bind them. A passkey shows nothing, as today.

### `execute(op, legIndex, signatures, engineData)`

0. Non-reentrant (OA-24). V4 already uses a reentrancy guard on Monad and the contracts build for Cancun
   (`contracts/action-policy/foundry.toml`), so transient storage is available on the three chains.
1. Time (OA-06). Legs strictly increasing by chain id (OA-03). Unused fields zero (OA-05a).
2. `leg = op.legs[legIndex]`; `leg.chainId == block.chainid`; the Safe has this module enabled; `leg.nonce` equals
   the Safe's module nonce.
3. Engine binding: for "set engine", `keccak256(engineData) == leg.engine.sessionsHash`; each decoded session uses
   the pinned OwnableValidator with init data of threshold 1 and one owner from `sessionKeys`; every policy in
   `userOpPolicies`, in each action's `actionPolicies` and in `erc7739Policies` is in `policies`; no decoded id is live
   on the Safe or repeated (OA-25a). For every other action, `engineData` is empty and `leg.engine` is empty.
4. The Safe's current owner state hashes to `op.ownersHash` (OA-04).
5. Signature slots (OA-02a): `t = getThreshold()`, `t > 0`, `signatures.length >= 65·t`, and for `i < t` the byte at
   `65·i + 64` is 0, 27 or 28. Then `Safe(leg.safe).checkSignatures(digest, preimage, signatures)`, with
   `preimage = 0x1901 ‖ domainSeparator ‖ structHash`. Contract owners get `preimage`; the passkey signers verify over
   `keccak256(preimage)`, which is the digest the passkey signed (T1 proves it on forks).
6. Nonce + 1 (OA-07).
7. The calls of `action` (below), each `execTransactionFromModule(target, 0, data, CALL)` and required to return
   true.
8. Postconditions (OA-23). Any failure reverts the leg, nonce included.

`bumpNonce()`: callable only by a Safe on itself (OA-08). Views for the app: `digest(op)`, `ownersHashOf(safe)`,
`nonceOf(safe)`.

### Calls per kind

| Action | Calls from the Safe | Postcondition |
|---|---|---|
| add owner | `addOwnerWithThreshold(subject, threshold)` | `subject` is owner, threshold |
| remove owner | `removeOwner(prev, subject, threshold)`, `prev` found by walking `getOwners()` | not owner, threshold |
| swap owner | `swapOwner(prev, other, subject)` | `subject` in, `other` out, threshold unchanged |
| change threshold | `changeThreshold(threshold)` | threshold |
| add guardian | `enableModule(recovery module)` if not enabled; `addGuardianWithThreshold(subject, threshold)` | module enabled, guardian, guardian threshold |
| remove guardian | `revokeGuardianWithThreshold(prev, subject, threshold)`, `prev` found on chain | not guardian, guardian threshold |
| cancel recovery | `cancelRecovery()` only if a recovery waits on this Safe | no recovery waits |
| set engine | for each id live before the leg: `revokeEnableSignature`, `removeSession`; registry `trustAttesters(1, [safe])` and `attest` (data: the digest, no expiry) for the pinned OwnableValidator (type 7) and then each listed policy, each without a live attestation by the Safe (OA-27); `enableSessions(decoded)` | live ids are exactly the enabled ones; each removed id's SmartSession nonce moved; `checkForAccount(safe, p)` passes for every listed policy and `checkForAccount(safe, OwnableValidator, 7)` passes |
| stop engine | for each live id: `revokeEnableSignature`, `removeSession` | no live id; each removed id's nonce moved |

The set-engine postcondition is what `MamoruMigrationCheck.assertMigrated` asserts today (only `keep` live, old ids'
nonces past their value before), read inline, so the module does not call it. Its ids come from SmartSession's own
list before the leg, not from an inventory. T1 (forks): the registry refuses `attest` while the Safe's attestation of
that module is live (`AlreadyAttested`, any data), so the module skips live records. After a revoke it stores the data
with SSTORE2 under a salt of attester, module, timestamp and chain id: the same data in the same block collides, and
the failed CREATE2 burns all the gas it was given. The digest as `data` never repeats. SmartSession's owner
`enableSessions` checks the session validator with module type 7, so the validator's self-attestation carries type 7;
a live one without it, or an expired one, fails the check and the leg reverts (the owner revokes it with an ordinary
Safe transaction). The module runs those checks itself after the attestations, for every listed policy even when no
session uses it, so OA-27 does not rest on `enableSessions`. The listed policies are strictly ascending (no duplicate
can meet `AlreadyAttested` inside one leg) and never name the OwnableValidator.

### Size and cost

Target under 12 KB of runtime code. Gas per leg is measured in OAS-63. The checks are one `getOwners`, one shared
signer read, one `checkSignatures` (a P-256 verification through `0x100` costs 6,900 gas on Ethereum, EIP-7951) and the
calls. The relayer pays; the module does not reimburse (spec, "Decision").

## The app and the operator

### Operation record

A D1 table for owner operations (`migrations/d1/XXXX_owner_ops.sql`): operation id, account, kind, typed arguments,
digest, signed bytes, `validUntil`, and one row per leg with chain id, Safe, nonce, state, transaction hash and the
proof of each state change (OA-17). Writes follow constitution XI: bytes and digest are stored before the first
submission, a timeout reconciles the same leg, `failed` needs proof.

### Flow

1. The app asks the Worker to prepare an operation from typed arguments (for example "add this key").
2. The Worker reads each chain (owners, nonce, module enabled, live sessions), refuses divergent owner states, builds
   the operation with `issuedAt` and `validUntil` (OA-06) and its digest, and stores it as `prepared`.
3. The app shows the operation in plain words and asks for one approval: a passkey assertion with the digest as
   challenge, or `eth_signTypedData_v4` for a wallet. A threshold of 2 asks the second signer the same way.
4. The Worker rebuilds the operation from the typed arguments, the same `issuedAt` and `validUntil`, and a fresh read
   of the chains, compares it with what was signed, and stores the signature (`authorized`). This catches a
   compromised front, not a compromised Worker (threats.md).
5. Each chain's operator simulates its leg and submits it from its relayer (`submitted`, `confirmed`), then reads the
   postcondition back (`verified`).
6. When every leg is verified: readiness (below), and the app reports done.

Walkaway (OA-22): the export is a JSON file with, per leg, the chain id, the target (the module), the calldata of
`execute` and the value 0. `scripts/walkaway/owner-ops-submit.html` is a self-contained page in the repo, with no network call
but the wallet's, that reads the file and sends each leg; `cast send` works too.

### Signers

- Add a passkey: `create`, then the relayer calls `createSigner(x, y, verifiers)` on every chain where the signer is
  not deployed (the factory is permissionless), then the add operation. The app refuses a key already present under
  either signer kind (OA-15).
- Add a wallet: wallet connect, a proof of control (a typed-data signature binding the address, the account, the
  operation id and an expiry), then the add operation approved by an existing owner.

## V4 and owner changes

V4 binds bridging to the owner state (spec 010, I4). `isReady` passes only while the account's current `ownersHash`
equals the one recorded when the remote was registered and announced (`MamoruActionPolicyV4.sol:1522`).

- **Siblings** (the account's own address on another chain): after an owner operation is verified on every chain,
  anyone calls `announceReady` on the home chain and the sibling's session relays the CCTP message. No approval.
- **A new sibling starts with the original owners.** Its address is the account's original initializer, so it is
  deployed with the owners and threshold the account had at creation, whatever they are now.
  - A sibling is deployed only if no original owner has been removed from the account. Otherwise a removed key,
    perhaps a leaked one, would own it; that chain gets no sibling (a remote, or nothing).
  - It then converges with one ordinary Safe transaction on that chain, signed by the original owners at the original
    threshold: `MultiSendCallOnly` with the owner and threshold changes since creation and `enableModule` of the
    module when the initializer lacks it. Not a module leg: the module may not be enabled there yet, and one leg
    carries one owner change.
- **V4 remotes** (another address, derived by V4): the address is CREATE2 over an initializer that holds the owners,
  with a salt that holds `ownersHash` (`MamoruActionPolicyV4.sol:690-694`). After any owner change the old remote can
  never be announced again; it can still send everything home with no readiness check. Owner-move
  (`apps/mamoru-operator/src/owner-move.ts`, #508) already does the rest with no approval: drain, bring the money
  home, `registerRemote` for the new owners, provision, `announceReady`. It costs time, gas and closed positions on
  that chain, at every owner change.
- **V4 remotes and the module:** V4 pins the remote initializer (`MamoruRemoteInit`), which does not enable the
  module, and owner-move replaces the remote at every owner change anyway. So a V4 remote never takes a leg. It
  needs none for owner changes. For Stop it needs one: until a later policy version, stopping a V4 remote is one
  per-chain owner transaction (finding 1), or the remote's own V4 session bringing the money home.
- **Design-C Safes** (older remotes, #251): they follow owner changes by a passkey prompt today. With the module
  enabled once, they take a leg like a sibling.

Recommendation for the next policy version, for the owner of the product to decide (spec open question 3): no new
derived remotes where a sibling is safe. A new chain gets a sibling at the account's own address, made with the
account's own initializer, which includes the module from OA-20. A sibling keeps its address across owner changes,
needs only a new announcement, takes every leg including Stop, and never closes positions because a signer was added.
The exception is the account whose original owners are all gone (above): it keeps a derived remote, or skips that
chain. Spec 014 already brings Monad money home, so few remotes would remain to migrate.

## Migration of existing accounts

- **Base and Ethereum siblings:** fold `enableModule(MamoruOwnerOps)` into the next owner Safe transaction on that
  chain (the What's new migration, the sibling setup of #309, a policy renewal). No extra prompt.
- **Accounts with no owner transaction coming:** one migration step per chain, offered once, in the two-step owner flow
  that exists.
- **New accounts:** `SafeModuleSetup.enableModules` in the setup already enables modules (`packages/account/safe/index.ts:84`);
  the module joins that list. This changes the counterfactual address of new accounts only.
- An account without the module on some chain still works: those legs fall back to today's per-chain Safe
  transaction, and the app counts the prompts honestly.

## Changes to today's code

Today every owner flow is "prepare on Base, one tap, then follow each other Safe with its own tap" (`nextFollow` over
`FOLLOW_CHAINS = [143, 1]`). The follow loop is what the module replaces. Paths: app = `apps/mamoru-app/src`, op =
`apps/mamoru-operator/src`, acct = `packages/account`.

| Area | Today | Change |
|---|---|---|
| contracts | V4 and older policies | new `contracts/owner-ops`; no change to V4 |
| acct | `live/index.ts:404-411` encodes the shared-signer contract signature; `stop/index.ts` builds `stopBatch`; `passkey-owner/` derives factory signers | new `owner-ops/`: typed data, digest, legs, `ownersHash` parity with Solidity, export format; reuse the signature encoding; `stopBatch` becomes a stop leg's engine data |
| app web | `lib/owner-flow.ts:105-185` (prepare, tap, submit), `lib/passkey-sign.ts:63-83` (`signOwnerTx`), add passkey `lib/account-security.ts:185-264`, wallet `lib/backup-owner.ts`, remove `lib/signers.ts`, guardian `lib/guardian.ts`, Start with sibling `lib/one-approval.ts` (two taps), Stop `home.tsx:1433` (Base only) | one owner-operation flow: prepare, one approval (`signOwnerOp`, digest as challenge, or typed data for a wallet), follow legs; the flows above call it |
| app api | follower logic per chain (`api/accounts/backup-owner.ts:86-100, 335-349`), one `checkBuilt` route per kind (`api/accounts/operator.ts:142-405`), recovery routes pinned to Base (`api/recovery/routes.ts:107, 294`) | one `checkOwnerOp`: rebuild the operation from typed arguments and every chain's state, compare, store |
| op | `hold()` (`operator.ts:4418`), `planStop` (6480), `afterOwner` (7884), `prepareSibling` (`bridge-out.ts:1670`), `driveReadiness` (`bridge-out.ts:2249`), owner-move (`owner-move.ts`) | each chain's operator simulates, submits and verifies its leg; Stop prepares every chain; readiness and owner-move start when every leg is verified |
| D1 | `account_owner_sets`, `backup_follow_holds`, `account_owner_removals`, `backup_owner_challenges` | `owner_ops` and `owner_op_legs`; the follow tables retire once no hold is open |
| registry | factory pinned on Base only; recovery module in TS | `MamoruOwnerOps`, `SafeWebAuthnSignerFactory` and the recovery module pinned on the three chains |
| CI | builds `sim-reader` only | contract unit tests and the 017 suite |

What goes away: the per-chain follow loop and its tables, one `checkBuilt` route per kind, and the chain special cases
in owner flows (`chainId !== 1` in the sibling builder, Base-pinned recovery and cancel).

## Technical debt this work pays, or sets up

| Debt | Where | What we do |
|---|---|---|
| Contract tests not in CI | `.github/workflows/ci.yml:31-35` | T8 adds Foundry unit tests to CI; fork tests run with a pinned public RPC block |
| Constants duplicated outside the registry | `ACCOUNT_STACK` (`chain-writes.ts:12`, `scenarios/monad/harness.ts:292`), `IRIS_API` (`operator/src/cctp.ts:20`, `routing/src/adapters/cctp.ts:16`), `TOKEN_MESSENGER_V2` (`account/return-home/index.ts:24`), the signer factory (`passkey-owner/index.ts:28`), per-chain Uniswap and token addresses (`one-auth/batch.ts:39-61`) | one source, the registry; the new module adds none |
| Signer factory pinned on Base only | registry | pinned on the three chains (T0) |
| Recovery module outside the registry | `guardian/module.ts` | moved into the registry once the Monad prestate is pinned again |
| Older policy and contract generations | `packages/policy/src` v1–v8, V1–V3 and PauseGate contracts | T9 lists which live sessions still name each; each generation goes when its last session does |
| Wallet connect on Base only | `wallet-connect.ts:15` | the module's typed data needs no chain switch (OA-21), but the per-chain fallback (a chain without the module, a V4 remote's Stop, Coinbase Wallet before T5) signs Safe transactions whose domain holds the chain id: T6 widens `optionalChains` to the account's chains |
| Scratch files | `apps/mamoru-app/shot-*.tmp.mjs` | removed in a cleanup PR |
