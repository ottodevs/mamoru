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
EIP712Domain(string name,string version,address verifyingContract)          // no chainId (OA-03)
OwnerOp(uint8 kind,address subject,address other,uint256 threshold,bytes32 ownersHash,
        uint48 issuedAt,uint48 validUntil,Leg[] legs)
Leg(uint256 chainId,address safe,uint256 nonce,bytes32 engine)
```

- `kind`: add owner, remove owner, swap owner, change threshold, add guardian, remove guardian, cancel recovery, set
  engine, stop engine.
- `subject` and `other`: the owner (or guardian) the operation is about; `other` is the old owner of a swap. Zero when
  unused. The same on every leg (OA-05).
- `threshold`: the resulting threshold, also for add and remove.
- `ownersHash`: the starting owner state, V4's formula (`MamoruRemoteSafe.ownersHash`), so a converged account also
  passes V4's readiness.
- `issuedAt`, `validUntil`: `validUntil − issuedAt ≤ 24 h`, `issuedAt ≤ now ≤ validUntil` (OA-06).
- `Leg.engine`: for set engine and stop engine, `keccak256` of the leg's engine data (session ids to remove, sessions to
  enable, the self-attestation records); zero otherwise.

### `execute(op, legIndex, signatures, engineData)`

1. Time: OA-06. Legs strictly increasing by chain id (OA-03).
2. `leg = op.legs[legIndex]`; `leg.chainId == block.chainid`; the Safe has this module enabled; `leg.nonce` equals
   the Safe's module nonce.
3. The Safe's current owner state hashes to `op.ownersHash` (OA-04).
4. Every signature's `v` is 0, 27 or 28 (OA-02). Then `Safe(leg.safe).checkSignatures(digest, preimage, signatures)`,
   with `preimage = 0x1901 ‖ domainSeparator ‖ structHash`. Contract owners get `preimage`; the passkey signers verify
   over `keccak256(preimage)`, which is the digest the passkey signed.
5. Nonce + 1.
6. The calls of `kind` (below), each `execTransactionFromModule(target, 0, data, CALL)` and required to return true.
7. Postconditions (OA-07). Any failure reverts the leg, nonce included.

`bumpNonce()`: callable only by a Safe on itself (OA-08). `digest(op)` and `ownersHashOf(safe)` are views the app uses.

### Calls per kind

| Kind | Calls from the Safe | Postcondition |
|---|---|---|
| add owner | `addOwnerWithThreshold(subject, threshold)` | owner, threshold |
| remove owner | `removeOwner(prev, subject, threshold)`, `prev` found by walking `getOwners()` | not owner, threshold |
| swap owner | `swapOwner(prev, other, subject)` | `subject` in, `other` out |
| change threshold | `changeThreshold(threshold)` | threshold |
| add / remove guardian | recovery module `addGuardianWithThreshold` / `revokeGuardianWithThreshold` (`prev` found on chain) | guardian set |
| cancel recovery | recovery module `cancelRecovery()` | no recovery waits |
| set engine | for each listed id: `revokeEnableSignature`, then `removeSession` if enabled; registry `trustAttesters` and `attest` for the listed policy records (today's enable flow, `packages/account/one-auth/index.ts:379`); `enableSessions(listed)` | removed ids off, enabled ids on |
| stop engine | for each listed id: `revokeEnableSignature`, then `removeSession` if enabled | every listed id off |

T1 checks whether a Safe that already self-attested needs the registry calls again; if not, set engine skips them when
the records exist.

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
2. The Worker reads each chain (owners, nonce, module enabled, sessions), refuses divergent owner states, builds the
   operation and its digest, and stores it as `prepared`.
3. The app shows the operation in plain words and asks for one approval: a passkey assertion with the digest as
   challenge, or `eth_signTypedData_v4` for a wallet. A threshold of 2 asks the second signer the same way.
4. The Worker rebuilds the operation from the typed arguments and the chains again, compares, and stores the signature
   (`authorized`).
5. Each chain's operator simulates its leg and submits it from its relayer (`submitted`, `confirmed`), then reads the
   postcondition back (`verified`).
6. When every leg is verified: readiness (below), and the app reports done.

The export button gives the operation and its signature as a JSON file; a static page in the repo (`apps/mamoru-app`
public route) submits it from any wallet (OA-22).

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
derived remotes. A new chain gets a sibling at the account's own address, made with the account's own initializer,
which includes the module from OA-20. A sibling keeps its address across owner changes, needs only a new
announcement, takes every leg including Stop, and never closes positions because a signer was added. Spec 014 already
brings Monad money home, so few remotes would remain to migrate.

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
| Wallet connect on Base only | `wallet-connect.ts:15` | not needed for signing (OA-21); kept |
| Scratch files | `apps/mamoru-app/shot-*.tmp.mjs` | removed in a cleanup PR |
