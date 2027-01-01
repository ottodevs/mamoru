# 017: Plan

How the validator, the app and the operator implement [`spec.md`](spec.md), and what changes in today's code.

## Architecture

```text
owner ──one approval──▶ app (Worker rebuilds every leaf, stores the approval: OA-17, OA-32)
                          │
                          ├── operation Base     ──▶ relayer ──▶ EntryPoint ──▶ Safe7579 ──▶ validator ──▶ Safe.checkSignatures
                          ├── operation Ethereum ──▶ relayer ──▶ EntryPoint ──▶ …
                          └── operation Monad    ──▶ relayer ──▶ EntryPoint ──▶ …
```

What changes in the account: one more validator installed in Safe7579. The fallback handler, SmartSession, the shared
signer, the recovery module and V4 stay as they are.

What changes in the product: owner operations stop being N Safe transactions and become one approval with one operation
per chain. The two-step owner flow of spec 014 (`WhatsNew` steps, `RemotePeer.migrateV4`, `checkBuilt`) is the pattern
this generalizes: the Worker builds, the owner approves, each chain's operator submits, the app follows each operation.
In the rest of this plan and in the app's records, a **leg** is one chain's operation.

## The validator

`contracts/owner-ops/src/Safe7579MultiChainValidator.sol`. Solidity 0.8.28, no constructor arguments, one epoch and one
count of revocations per account as its only storage, CREATE2 through the canonical deterministic deployer. 4.4 KB of
runtime code.

```text
EIP712Domain(string name,string version,address verifyingContract)       // "Safe Multichain Approval", "1"; no chainId
MultiChainApproval(bytes32 merkleTreeRoot,uint48 validAfter,uint48 validUntil)

leaf      = keccak256(abi.encode(LEAF_TYPEHASH, userOpHash, epochOf[account]))   // userOpHash: account and chain id
signature = uint8 depth ‖ uint48 validAfter ‖ uint48 validUntil ‖ bytes32[depth] proof ‖ Safe signatures
callData  = execute(0x01 00…, [ validator.requireNotRevoked(revocationsOf[account]), the operation's calls… ])
```

How a call arrives: the EntryPoint calls `validateUserOp` on the Safe, which falls back to Safe7579. Safe7579 v1.0.0 reads
the validator's address from the top 160 bits of the nonce and, if it is installed, calls it through
`Safe.execTransactionFromModule`. So the validator's `msg.sender` is the Safe, and the `userOpHash` is the EntryPoint's.
The validator then:

1. refuses an operation whose `sender` is not the caller, and any nonce but its own, lane 0 (OA-07);
2. reads depth and window, and refuses a window that is not bounded (OA-06);
3. hashes the operation with the account's epoch into the leaf, and the leaf up the proof to the root;
4. checks the layout of the Safe signatures against the Safe's threshold (OA-02a);
5. calls `Safe.checkSignatures(keccak256(preimage), preimage, signatures)`;
6. sets the epoch to `keccak256(epoch ‖ the operation's signature)` and returns the window to the EntryPoint (OA-08).

Every refusal is `SIG_VALIDATION_FAILED`, never a revert, so an operation can be simulated. An owner contract that runs out
of gas reads as a refusal too: `AA24` with a tight `verificationGasLimit` can mean gas. Validation reads no clock (ERC-7562).

The gas limits are signed before the signature exists, and another limit needs another approval. A simulation with a dummy
signature misses the owner check and the epoch's write. So the app adds both to the limit before it asks: 22,100 gas for the
write while the account's epoch is 0, 5,000 after that. It then simulates the exact signed operation (step 5 of the flow).

`revokeAll()` sets the caller's epoch to `keccak256(epoch, blockhash(block.number - 1), block.timestamp, account)`, adds one
to its count and emits `ApprovalsRevoked`. On live Monad that block hash is not zero (`results/t2-validator-forks.md`). The
app reads `epochOf` and `revocationsOf` on every chain when it builds a tree, and builds it again if one changed before the
prompt. It never computes the next epoch: whoever sends an operation can encode its signature another way, which gives
another epoch (OA-08a).

`requireNotRevoked(expected)` reverts when the caller's count is another one. It is the first call of every operation's
batch (OA-38), because the EntryPoint validates a whole bundle before it runs any of it: a leg validated before a
`revokeAll` in the same bundle would otherwise run after it. It cannot compare epochs: the operation's own validation has
changed the epoch by then. The Safe calls it through Safe7579's batch, so the caller it sees is the account.

What is not in the contract, and who does it: building each chain's calldata, checking every leaf (OA-32), simulating, and
reading the result back (OA-23). These are the app's, the Worker's and the operator's, below.

### Cost

Measured in `results/t2-validator-forks.md`. The operation has `maxFeePerGas` 0, so the EntryPoint asks the account for
nothing and the relayer pays its own `handleOps` transaction: about 238,000 gas to add a signer with a passkey, against
122,000 for today's Safe transaction. The first call of OA-38 is 22,000 of them: 2,500 for the check, the rest for a batch in
place of a single call. Public bundlers do not take an operation without a fee; the relayer and the export
call `handleOps` directly, as the operator already does for sessions.

Monad charges the gas limit, not the gas used, and the EntryPoint needs the signed `callGasLimit` to be available
(`AA95` otherwise). Each leaf has its own limits, so Monad's are set tight.

## The app and the operator

### Operation record

A D1 table for owner operations (`migrations/d1/XXXX_owner_ops.sql`): operation id, account, kind, typed arguments,
root, signed bytes, `validUntil`, and one row per leg with chain id, operation, proof, state, transaction hash and the
proof of each state change (OA-17). Writes follow constitution XI: bytes and digest are stored before the first
submission, a timeout reconciles the same leg, `failed` needs proof.

### Flow

1. The app asks the Worker to prepare an operation from typed arguments (for example "add this key").
2. The Worker reads each chain (owners, nonce, epoch, revocation count, validator installed and with code, live sessions, the
   recovery modules, their delay and whether a recovery waits), builds each chain's operation, with its first call (OA-38),
   and the tree, with the window of OA-06, and stores it as `prepared`. If a recovery waits on any chain, it prepares the
   cancel and nothing else; if a delay is not longer than `MAX_WINDOW`, it prepares nothing (OA-04b).
3. The app rebuilds every leaf itself (OA-32), checks again that no recovery waits, shows the operation in plain words and asks for one approval: a passkey
   assertion with the digest as challenge, or `eth_signTypedData_v4` for a wallet. A threshold of 2 asks the second
   signer the same way.
4. The Worker rebuilds the tree from the typed arguments, the same window and a fresh read of the chains, compares the
   root with what was signed, refuses an operation whose first call is not the one of OA-38, refuses all of them when a
   recovery now waits on any chain and this is not its cancel (OA-04b), and stores the signature (`authorized`). This catches a compromised front, not a compromised Worker (threats.md).
5. Each chain's operator simulates its leg and submits it from its relayer (`submitted`, `confirmed`), then reads the
   result back (`verified`). A leg that fails in simulation is not sent, so its nonce is not spent. Each `handleOps` holds
   one account, or the relayer sends the others again after a `FailedOp` (OA-36).
6. When every leg is verified: readiness (below), and the app reports done.

Walkaway (OA-22): the export is a JSON file with, per leg, the chain id, the EntryPoint, the calldata of `handleOps` and
the value 0. `scripts/walkaway/owner-ops-submit.html` is a self-contained page in the repo, with no network call but the
wallet's, that reads the file and sends each leg; `cast send` works too. The tools that build calls themselves, with the
Worker off, put `requireNotRevoked` first in every operation and `revokeAll` in every ordinary Stop, owner change, install and
uninstall, as the Worker would ask (OA-35, OA-38).

Runbook, after a front compromise: call `revokeAll` for the account on **every** chain, idle ones too, in ordinary Safe
transactions built from a clean path (the walkaway page on a clean machine, not the app). A chain nobody touches keeps what
was signed for it. T6 puts this line in the operations runbook.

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
  - It then converges with one approval of an original owner: an ordinary Safe transaction on that chain that makes the
    owner and threshold changes since creation and installs the validator, or, when the account was created with the
    validator in its setup, a leg whose init code creates the sibling and whose calls make the changes.
- **V4 remotes** (another address, derived by V4): the address is CREATE2 over an initializer that holds the owners,
  with a salt that holds `ownersHash` (`MamoruActionPolicyV4.sol:690-694`). After any owner change the old remote can
  never be announced again; it can still send everything home with no readiness check. Owner-move
  (`apps/mamoru-operator/src/owner-move.ts`, #508) already does the rest with no approval: drain, bring the money
  home, `registerRemote` for the new owners, provision, `announceReady`. It costs time, gas and closed positions on
  that chain, at every owner change.
- **V4 remotes and the validator:** V4 pins the remote initializer (`MamoruRemoteInit`), which does not install the
  validator, and owner-move replaces the remote at every owner change anyway. So a V4 remote never takes a leg. It needs
  none for owner changes. For Stop it needs one: until a later policy version, stopping a V4 remote is one per-chain owner
  transaction (finding 1), or the remote's own V4 session bringing the money home.
- **Design-C Safes** (older remotes, #251): they follow owner changes by a passkey prompt today. With the validator
  installed once, they take a leg like a sibling.

Recommendation for the next policy version, for the owner of the product to decide (spec open question 3): no new
derived remotes where a sibling is safe. A new chain gets a sibling at the account's own address, made with the
account's own initializer, which includes the validator from OA-20. A sibling keeps its address across owner changes,
needs only a new announcement, takes every leg including Stop, and never closes positions because a signer was added.
The exception is the account whose original owners are all gone (above): it keeps a derived remote, or skips that
chain. Spec 014 already brings Monad money home, so few remotes would remain to migrate.

## Installing the validator

Safe7579 asks the ERC-7484 registry about a validator when it installs it, and never again (an executor is asked about on
every execution too, so the registry must not stay off). Nobody has attested this validator, so both ways in have to deal with that. Each is a fork test.

- **An existing account** (Base, Ethereum siblings, design-C Safes): one owner transaction per chain, a `MultiSend` of
  calls: first `validator.revokeAll()`, then three of the Safe to itself: `setRegistry(0, [], 0)`, `installModule(1,
  validator, "")` and `setRegistry(registry, attesters, threshold)`. The first one is not optional: every account starts at
  epoch 0, so an approval signed before the install would work after it, and a reinstall would bring back the ones from before
  the uninstall. Like every `revokeAll`, it is a `CALL` to a validator that has code on that chain (OA-35). The registry is
  off only inside that batch and no third party takes part. It is folded into the next owner transaction on that chain (a
  migration, the sibling setup of #309, a policy renewal), or is one step of its own. Whoever builds the batch
  chooses the attesters it puts back, so the Worker reads the registry, the attesters and the threshold before, and
  refuses a batch that leaves others, unless the change is the operation itself (OA-27).
  - The path the engine's policies use today also works (register the module, trust the Safe itself, self-attest,
    install). It is not the default: a registration names a resolver, anyone can make the first one, and a hostile
    resolver would block the attestation.
- **A new account:** the launchpad's `addSafe7579` always sets the registry with the Rhinestone attester, so a setup with
  the validator reverts there. The setup instead delegatecalls a small contract that enables Safe7579 and calls
  `initializeAccount` with both validators and no registry, as `MamoruRemoteInit` does for V4 remotes, and then
  `setRegistry` with the registry and its attesters, all inside `Safe.setup`. It does not call `revokeAll`: an approval that
  creates the account has to name its epoch, 0, and changes it in the same operation. An account created any other way calls
  it in its first owner transaction, and gets money only after the app has read back its owners, modules, validators and
  fallback handler (OA-35). The tests carry a
  helper for it; the production one is part of T4b. It changes the address of new accounts only.
- **Taking it out:** `revokeAll` and `uninstallModule`, one ordinary owner transaction per chain, with Mamoru off. Sessions
  go on.
- An account without the validator on some chain still works: those legs fall back to today's per-chain Safe
  transaction, and the app counts the prompts honestly.

## Changes to today's code

Today every owner flow is "prepare on Base, one tap, then follow each other Safe with its own tap" (`nextFollow` over
`FOLLOW_CHAINS = [143, 1]`). The follow loop is what the validator replaces. Paths: app = `apps/mamoru-app/src`, op =
`apps/mamoru-operator/src`, acct = `packages/account`.

| Area | Today | Change |
|---|---|---|
| contracts | V4 and older policies | new `contracts/owner-ops`; no change to V4 |
| acct | `live/index.ts:404-411` encodes the shared-signer contract signature; `stop/index.ts` builds `stopBatch`; `passkey-owner/` derives factory signers | new `owner-ops/`: leaves, tree, typed data, digest, parity with Solidity, export format; reuse the signature encoding and `executeCallData`; `stopBatch` becomes the calls of a stop leg; `safe/index.ts` gets the setup of OA-20 |
| app web | `lib/owner-flow.ts:105-185` (prepare, tap, submit), `lib/passkey-sign.ts:63-83` (`signOwnerTx`), add passkey `lib/account-security.ts:185-264`, wallet `lib/backup-owner.ts`, remove `lib/signers.ts`, guardian `lib/guardian.ts`, Start with sibling `lib/one-approval.ts` (two taps), Stop `home.tsx:1433` (Base only) | one owner-operation flow: prepare, one approval (`signOwnerOp`, digest as challenge, or typed data for a wallet), follow legs; the flows above call it |
| app api | follower logic per chain (`api/accounts/backup-owner.ts:86-100, 335-349`), one `checkBuilt` route per kind (`api/accounts/operator.ts:142-405`), recovery routes pinned to Base (`api/recovery/routes.ts:107, 294`) | one `checkOwnerOp`: rebuild the operation from typed arguments and every chain's state, compare, store |
| op | `hold()` (`operator.ts:4418`), `planStop` (6480), `afterOwner` (7884), `prepareSibling` (`bridge-out.ts:1670`), `driveReadiness` (`bridge-out.ts:2249`), owner-move (`owner-move.ts`) | each chain's operator simulates, submits and verifies its leg; Stop prepares every chain; readiness and owner-move start when every leg is verified |
| D1 | `account_owner_sets`, `backup_follow_holds`, `account_owner_removals`, `backup_owner_challenges` | `owner_ops` and `owner_op_legs`; the follow tables retire once no hold is open |
| registry | factory pinned on Base only; recovery module in TS | `Safe7579MultiChainValidator`, `SafeWebAuthnSignerFactory` and the recovery module pinned on the three chains |
| CI | builds `sim-reader` only | contract unit tests and the 017 suite |

What goes away: the per-chain follow loop and its tables, one `checkBuilt` route per kind, and the chain special cases
in owner flows (`chainId !== 1` in the sibling builder, Base-pinned recovery and cancel).

## Technical debt this work pays, or sets up

| Debt | Where | What we do |
|---|---|---|
| Contract tests not in CI | `.github/workflows/ci.yml:31-35` | T8 adds Foundry unit tests to CI; fork tests run with a pinned public RPC block |
| Constants duplicated outside the registry | `ACCOUNT_STACK` (`chain-writes.ts:12`, `scenarios/monad/harness.ts:292`), `IRIS_API` (`operator/src/cctp.ts:20`, `routing/src/adapters/cctp.ts:16`), `TOKEN_MESSENGER_V2` (`account/return-home/index.ts:24`), the signer factory (`passkey-owner/index.ts:28`), per-chain Uniswap and token addresses (`one-auth/batch.ts:39-61`) | one source, the registry; the validator adds none |
| Signer factory pinned on Base only | registry | pinned on the three chains (T0) |
| Recovery module outside the registry | `guardian/module.ts` | moved into the registry once the Monad prestate is pinned again |
| Older policy and contract generations | `packages/policy/src` v1–v8, V1–V3 and PauseGate contracts | T9 lists which live sessions still name each; each generation goes when its last session does |
| Wallet connect on Base only | `wallet-connect.ts:15` | the approval's typed data needs no chain switch (OA-21), but the per-chain fallback (a chain without the validator, a V4 remote's Stop, Coinbase Wallet before T5) signs Safe transactions whose domain holds the chain id: T6 widens `optionalChains` to the account's chains |
| Scratch files | `apps/mamoru-app/shot-*.tmp.mjs` | removed in a cleanup PR |
