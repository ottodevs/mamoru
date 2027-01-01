# 017: One approval per owner operation, on every chain of the account

Ticket: otto/mamoru#598 (milestone "One authorization"). Related: #604 (approvals cut without new contracts), #116
(session grants inside the Safe setup, one ceremony at sign-up), #494 (owner set consistent across chains), #498
(audit gate for owner changes), #508 (owner-move of V4 remotes), #496 (second passkey), #512 (recovery module), #333
and #361 (one approval in the UI), spec 010 (V4, invariant I4), spec 014 (two-step owner flow).
Status: draft r2, 1 Jan 2027. The approval is now checked by an ERC-7579 validator, proven on forks
([`results/t2-validator-forks.md`](results/t2-validator-forks.md)); r1's closed-list Safe module is not built. Nothing is
deployed, and an external audit comes before any mainnet deploy (T7).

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

**One sentence:** the owner approves one list of operations once; on each chain a validator installed in the account
checks that approval against that Safe's own owners, and the EntryPoint runs that chain's operation.

- Each chain's work is an ordinary ERC-4337 user operation of the account. The owners sign the root of a Merkle tree of
  these operations, each bound to the account's epoch on its chain, and a time window, as EIP-712 typed data whose
  domain has no chain id.
- `Safe7579MultiChainValidator` (`contracts/owner-ops/src`) rebuilds the root from the operation and its proof and calls
  `Safe.checkSignatures`, the Safe's own owner check. Passkeys, security keys, wallets and any threshold work as they do
  today. No second owner registry, no admin; its only storage is the epoch and a count of revocations.
- An operation that passes validation changes the epoch, so an approval runs at most one operation per chain and ends
  there ("How an approval ends").
- The first call of every operation the app builds checks that the account has revoked nothing since (OA-38).
- It is a validator of Safe7579, beside SmartSession. Safe7579 stays the fallback handler. The Safe stack is unchanged;
  the account gets one more installed module.
- Anyone may submit an operation with `EntryPoint.handleOps`. The operation carries no fee, so the account pays nothing:
  the Mamoru relayer pays by default, and the owner can do it from any wallet when Mamoru is down.

The check is a port of Candide's `Safe4337MultiChainSignatureModule` (LGPL-3.0-only, audited by Nethermind, NM-0874).
Candide's contract cannot be used as it is: it wants the fallback-handler slot, which Safe7579 holds. The port has a
generic name and no Mamoru address in it, so any Safe7579 account can use it.

### What r2 replaces, and why

r1 was a new Safe module with one nonce per Safe that ran only a closed list of owner calls, each typed in the signed
message.

| | r1, closed-list module | r2, validator |
|---|---|---|
| New code that guards every account | target under 12 KB: nonce, legs, nine actions, engine rules, postconditions | 4.4 KB: proof, window, signature layout, epoch, revocation count |
| Replay, execution, re-entry | ours | EntryPoint v0.7 and Safe7579, already in every session; the epoch ends what is left of an approval |
| What one approval can do | the listed owner calls | any call of the account (given up, below) |
| `prevOwner`, owner lists that differ between chains | every chain must start from the same owners | each chain has its own calldata, so each may differ |
| A chain where the account does not exist yet | not possible | the same approval creates it, when the validator is in its setup |

What r2 gives up, on purpose:

1. **No bound on the action.** One approval can authorize any call on every chain, a transfer included. r1's list held
   "add an owner", which is already full control, so the list limited mistakes, not an attacker.
2. **A wallet shows a root and a window**, not the action. The app must rebuild every leaf before it asks (OA-32).
3. **The owner state is not in the message.** An approval by an owner who stays an owner outlives a change made by
   another path, unless that change calls `revokeAll` (OA-04b, OA-35).
4. **A failed execution spends the approval.** The nonce moves although nothing changed (OA-07), and that chain needs a
   new approval. The relayer simulates first.

### How an approval ends

A front that gets one blind prompt can sign a tree of its own: up to 1,024 operations, one for each of the next nonces, in
a window that opens months later. The nonce moves by one, so it only moves on to the next of them. The epoch is what ends
them (OA-08):

- **By an operation.** The validator replaces the account's epoch with a hash of the epoch and the operation's own
  signature. A tree cannot hold its own signature's hash, so every other leaf of that tree on that chain is void, and so is
  every approval signed before it. It happens in validation: the EntryPoint validates a whole bundle before it runs any
  of it, so a change made by the operation's own calls would come too late for a second leaf in the same bundle, and would
  be undone when the operation fails.
- **By `revokeAll`.** The account calls it in the transactions that do not come through an approval (OA-35). Its value uses
  the last block's hash, so it is known one block ahead.

**The exception.** A tree signed when the next epoch is already known can name it. Two ways to know it: to hold the
signature of an operation that has not landed yet (a front that says "it failed, approve again" holds the first one), or to
know the block before a `revokeAll`. Such a tree outlives that operation or that `revokeAll`, and ends with the one after.

**The same bundle.** The epoch is read in validation, and a leg that is already validated still runs. Anyone can take the
public bytes of a pending leg and of the owner's ordinary Stop, and send one bundle: an operation of their own that runs
the Stop, then the leg. Without more, the engine starts after the Stop. So the account also has a count that only
`revokeAll` raises, and the first call of every operation the app builds is `requireNotRevoked(count)`, with the count read
when the tree was built (OA-38). After a `revokeAll` it reverts, and the whole batch with it. This protects the operations
the app builds. It gives nobody a new authority, and it takes none from a hidden operation: one that leaves the call out
keeps the ability it had to run after a Stop in the same bundle, and so to put back what the Stop just cleared.

What stays, and the app must not promise otherwise:

- Until one of the two lands **on a chain**, a hidden operation works there, now or on any later day its window names. A
  compromised front can do that today as well, one prompt per chain.
- The count knows `revokeAll` and nothing else. A recovery, or an owner change or an uninstall made in another app, does not
  raise it: a leg validated before it in the same bundle still runs after it.
- A leg the app built that lands just **before** an ordinary Stop, in the same bundle or in the transaction before, runs. The
  contract cannot stop it; the Stop has to undo it (OA-28).
- A chain that the honest operation did not touch keeps its epoch. Only a Stop or an owner operation there ends what was
  signed for it.
- Where the account does not exist yet, its epoch is 0 and nobody can call `revokeAll` for it. An account made by an
  approval changes it in that same operation; one made any other way calls `revokeAll` before money goes there (OA-35).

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
validator (plan, "V4 and owner changes"), so stopping it stays one owner transaction until the next policy version. Each
extra signer of a higher threshold adds one approval per operation, never per chain.

## Findings outside the validator

Read while counting. They stand on their own and get their own tickets; this spec only makes them cheaper to fix.

1. **Stop reaches Base only.** No code removes the session of the Ethereum sibling or of the Monad remote when the
   home account stops (#604 item 6 confirmed; #320 carries the spec 010 task). Spec 010's "Stop means every chain"
   and its read-back rule have no code yet. Until the validator ships, Stop must prepare one leg per chain, one prompt each.
2. **Recovery runs on Base only.** The app's recovery routes and the cancel pin Base. Whether the Ethereum sibling or
   a design-C Safe keeps the old owners after a recovery is not confirmed in code. A V4 remote follows through
   owner-move. The guardian of a V4 remote has Worker routes but no client.
3. **Adopting V4 has no screen** (`migrate-v4` exists in the operator and the Worker; #333), and there is no code to
   adopt a later V4 version on every chain.
4. **The contract tests are not in CI** (`.github/workflows/ci.yml` builds `sim-reader` only).

## Requirements

r2 keeps r1's numbers. A number missing here belonged to the closed-list module and is dropped: OA-04, OA-04a, OA-05a,
OA-09, OA-10, OA-24, OA-25 and OA-25a. OA-23 moves from the chain to the app.

### Authorization

- **OA-01** One approval covers every operation in its tree. The number of prompts never depends on the number of chains.
- **OA-02** The validator checks owners with `Safe.checkSignatures(digest, preimage, signatures)` on the operation's
  account, which is also its caller.
- **OA-02a** The signature bytes have one layout: `threshold` slots of 65 bytes with `v` 0 (a contract owner), 27 or 28 (a
  wallet over the typed data), then the contract signatures in slot order, and nothing else. Approved hashes (`v` 1) and
  `eth_sign` (`v` above 30) are refused.
- **OA-03** The EIP-712 domain is `name` "Safe Multichain Approval", `version` "1" and `verifyingContract` (the
  validator), with no `chainId` in the domain object or the `EIP712Domain` type. The message is
  `MultiChainApproval(bytes32 merkleTreeRoot,uint48 validAfter,uint48 validUntil)`.
- **OA-03a** A leaf is `keccak256(abi.encode(LEAF_TYPEHASH, userOpHash, epoch))`. The EntryPoint v0.7 `userOpHash` covers
  account, nonce, init code, calls, gas limits, fees, paymaster, EntryPoint and chain id, so nothing of an operation is
  outside the approval; `epoch` is `epochOf(account)` on that chain. A tree of one leaf uses the same leaf. Pairs are
  hashed in ascending order; the tree is at most 10 deep.
- **OA-04b** Owners are checked when an operation is validated, against the Safe's owners at that moment. An owner removed
  before that cannot approve. A leg validated before the removal, in the same bundle, still runs, unless the removal calls
  `revokeAll` (OA-35, OA-38). Another owner's pending approval ends with the epoch.

  A recovery calls no `revokeAll`. Anyone can finalize it once its delay is over, and its new owner list may keep an old
  owner. So:
  - While a recovery waits on **any** chain of the account, the app asks for no approval on any chain, except the one that
    cancels it. The Worker reads this on every chain when it prepares an operation and again before it stores the signature,
    and the app before it asks.
  - The rule rests on a recovery delay longer than `MAX_WINDOW` (one day): then what the app had signed before the recovery
    started has expired when the recovery can be finalized. The Worker checks the delay on each chain, in the code of every
    recovery module the Safe has, and an account with a shorter one gets no approvals.
  - The cancel leg can be validated before a finalize and run after it. After its first call it holds only calls that revert
    once no request exists, so it then changes nothing. A chain where no recovery waits gets no leg.
  - A Stop while a recovery waits goes by ordinary Safe transactions, one per chain (OA-28).
  - The first owner transaction after a recovery, on each chain, calls `revokeAll`. It protects from the moment it runs: what
    a new owner signed earlier, for the same epoch, can land between the finalize and that transaction.
- **OA-05** The app builds each chain's calldata from the same typed arguments and that chain's state (`prevOwner`
  included).
- **OA-06** The Worker sets `validAfter` 60 seconds in the past and `validUntil` one hour later. The validator refuses a
  window over 24 hours, one that ends before it starts, and `validUntil` 0 ("forever" in ERC-4337). The EntryPoint
  enforces the window.
- **OA-07** Replay is the EntryPoint's nonce. The validator accepts only its own nonces, lane 0, so an account's approvals
  run in one order. An operation that validates and then fails has spent its nonce and its approval on that chain. One that
  is refused, or sent outside its window, has spent nothing.
- **OA-08** An approval is good for one epoch of the account on each chain. Every operation that passes validation changes
  the epoch, to a value its own tree cannot name; `revokeAll()`, called by the account, changes it too. Both end every
  pending approval on that chain whatever its nonce or window, except one signed when the new value was already known, which
  ends with the operation or `revokeAll` after ("How an approval ends"). `EntryPoint.incrementNonce` alone ends nothing.
  Installing or uninstalling changes no epoch.
- **OA-08a** Whoever sends an operation can encode its signature another way (the twin of a P-256 signature, for one), and
  that changes the epoch it makes. The app reads `epochOf` again for every tree and never computes it.
- **OA-23** After an operation lands, the app reads back what it changed on each chain before it reports it: owners and
  threshold, guardians, that no recovery waits, or the live session ids.
- **OA-32** Before the app asks for an approval, and before the Worker stores it, each rebuilds every leaf from the typed
  arguments and its own reads of the chains, and compares the root. A chain sees only its own leaf, so a harmful one for
  another chain shows nowhere else.
- **OA-35** Every transaction the app builds outside an approval that installs or removes the validator, changes owners or
  guardians, or stops the engine, calls `revokeAll()` in the same batch, and the Worker refuses one without it. The app puts
  it **first** in the batch. The batch reverts whole, so what it ends does not depend on the position; the fork tests have
  it first and last for the Stop and the install, and last for the owner change and the uninstall. The Worker checks that it is a `CALL`, with value 0,
  to the validator's address, and that there is code there on that chain: a `DELEGATECALL`, or a call to an address with no
  code, succeeds and revokes nothing. An operation under an approval needs no `revokeAll`: the contract changes the epoch.
  Two more transactions call it:
  - the first owner transaction after a recovery, on each chain (OA-04b);
  - the first owner transaction of any account made without an approval: a sibling, or a first account with the validator in
    its setup. An operation signed for epoch 0 can land between the creation and that transaction, and it can leave things
    no list shows, such as a token allowance. So after that transaction the app reads the EntryPoint's nonce for the
    validator, lane 0: 0 means that no approval ever ran there. It also reads back the owners and threshold, the modules,
    the validators and the fallback handler. Money goes there only when the nonce is 0 and the rest is what the setup and
    that transaction left.
- **OA-38** Every operation the app builds under an approval is one `execute` in Safe7579's batch mode that reverts whole
  (call type `0x01`, exec type `0x00`). Its first call goes to the validator, with value 0:
  `requireNotRevoked(revocationsOf(account))`, with the count of that chain read when the tree is built. The Worker refuses
  an operation without it, with it in another place, in another mode, or with another count, and checks that the validator
  has code on that chain. On a chain where the account does not exist yet the count is 0.
- **OA-36** Once one leg lands, its root, its proof and the signatures are public. Anyone who has another leg's operation, or
  can rebuild it, can land it, or land one that fails and so spend it. The app therefore simulates every leg before it
  sends the first, sends them together, reads the result on each chain whoever sent it, and asks for a new approval for a
  chain whose leg was spent. The relayer puts one account in each `handleOps`, or sends the others again after a `FailedOp`:
  a leg that a stranger landed first makes the whole bundle revert.
- **OA-33** The validator never signs a message for the account: its ERC-1271 path always refuses.

### The validator

- **OA-11** No owner, admin, pause or upgrade, and no storage but one epoch and one count of revocations per account.
  `revokeAll` emits `ApprovalsRevoked(account, revocations, epoch)`, for monitors. It is deployed with CREATE2 through the
  canonical deterministic deployer (`0x4e59b44847b379578588920cA78FbF26c0B4956C`) with no constructor arguments, so one
  address means one code on Base, Monad and Ethereum.
- **OA-34** Validation follows ERC-7562 for an account that exists, so a public bundler can take an operation that pays its
  own fee. The epoch is storage associated with the account (STO-021). An operation that creates its account would need a
  staked factory (STO-022) and Safe's is not staked, so it goes through `handleOps`; SmartSession's own storage in that
  setup already meant that.
- **OA-37** The `userOpHash` the validator gets is the EntryPoint's. That holds for Safe7579 v1.0.0, which is immutable and
  has no pre-validation hooks. A later adapter with hooks that can replace the hash or the signature must not be used with
  this validator unless the account has none installed. The Safe is 1.4.1. Safe 1.5.0 still has this `checkSignatures`, but
  it ignores the preimage and asks contract owners (passkeys) over the hash: not tested, so not supported.
- **OA-39** No session policy allows a call to the validator, and no Safe module, executor or other, makes one for the
  account. A session that calls `revokeAll` voids a pending Stop, and a direct `validateUserOp` call spends an approval
  without running it. `checkBuilt` refuses the validator as a target of a session or a policy it builds, and of any call
  but those of OA-35 and OA-38. It cannot see what the code of an installed module calls: there the control is the list of
  modules the app installs, and an account with a module that is not on it gets no approvals (this covers a recovery module
  the Worker does not know, OA-04b).

### Engine operations

Start, a policy change and Stop are today's batches, carried as an operation's calls. What the batch may hold is checked
off chain, as today.

- **OA-12** Set engine leaves exactly the listed sessions live on that chain: every session live before it has its ENABLE
  signatures revoked and is removed, in the same batch as the enable.
- **OA-27** Set engine's registry calls are the Safe's self-attestation only, and replace any trust in another attester.
  T1 has the registry's rules.
- **OA-13** Stop revokes ENABLE signatures and removes every live session, on every chain where the account has one, with
  one approval.
- **OA-29** A Safe without the validator (a V4 remote) is stopped by its own owner transaction, listed on the same screen.
- **OA-30** The operator pauses the account as soon as a Stop approval arrives.
- **OA-31** The app reports the account stopped only when every chain reads back no live session (spec 010).
- **OA-28** A Stop sent as an ordinary Safe transaction (today's path, or by the owner with Mamoru off) also calls
  `revokeAll` (OA-35), so no pending approval the app built can start the engine again, not even one validated in the same
  bundle (OA-38). The exception of OA-08 holds here too: an approval signed when the next epoch was already known ends with
  the operation or `revokeAll` after the Stop. Two things the contract does not stop:
  - A pending set-engine that lands just before an ordinary Stop starts its sessions, and a Stop that lists only the sessions
    live when it was built leaves them running. So the ordinary Stop also removes the session ids of every set-engine that is
    pending, and the app reads back that no session is live (OA-31).
  - A leg signed earlier can land just before a Stop that came through an approval and take its nonce. The app then sends the
    Stop as an ordinary Safe transaction.

### Signers

- **OA-14** A second passkey or a security key is a `SafeWebAuthnSignerFactory` signer. Its address depends only on
  the key, the verifiers and the factory, so it is the same on every chain once the factory and its singleton match.
  The relayer deploys the signer on each chain (permissionless) before the operation that adds it.
- **OA-15** The app refuses a key that is already an owner, under either signer kind. The two-method rule counts
  distinct keys, not owner addresses.
- **OA-16** Replacing the first passkey adds a factory signer and removes the shared signer. The app never
  reconfigures the shared signer, because that takes a `DELEGATECALL`. The shared signer's stored key stays in the
  Safe's storage, but `ownersHash` reads it only while the shared signer is an owner (`MamoruActionPolicyV4.sol:642`),
  so it leaves no trace in the owner state.

### Operation record and chains

- **OA-17** The app prepares at most one owner operation per account at a time, except Stop, which supersedes a
  pending one. Two open approvals share the nonce and the epoch, and anyone picks which one lands. The app stores the signed bytes, the digest and every leg before any submission (constitution XI). Each leg
  goes `authorized` → `submitted` → `confirmed` → `verified`, or `expired`, or `failed` with proof. The user sees one
  result. It reads "done" only when every leg is verified.
- **OA-18** A removed signer is not reported removed while it still owns any Safe of the account, empty siblings
  included; only a drained V4 remote that owner-move has replaced is excluded.
- **OA-19** After an owner operation is verified on every chain, readiness is restored with no approval: a sibling
  gets a new `announceReady`; a V4 remote is renewed by owner-move, as today (plan, "V4 and owner changes").
- **OA-20** New accounts get the validator in their Safe setup. An existing account installs it once per chain, in the
  next owner transaction it signs there anyway, or in a migration step of its own (plan, "Installing the validator").

### Wallets and walkaway

- **OA-21** A wallet owner signs the same typed data, whatever chain it is connected to.
- **OA-22** Walkaway (constitution X): the app exports a signed approval as a file holding, per chain, the EntryPoint, the
  `handleOps` calldata and the chain id. Anyone can submit it with any wallet, `cast`, or a self-contained HTML page kept
  in the repo and opened locally, with Mamoru, the Worker and the operator off. It needs no bundler. The Worker's refusals
  do not cover these tools, so they build the same calls: `requireNotRevoked` first in every operation (OA-38), and
  `revokeAll` in every ordinary Stop, owner change, install and uninstall (OA-35).

## Out of scope

- Moving money. Withdrawals stay one Safe transaction on the chain that holds the money. The validator could carry one;
  the app does not build it.
- Spending permissions to an external address with no approval.
- One ceremony at sign-up (#116). This spec keeps the way open: the validator goes into the setup of new accounts.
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
   (GS024). The validator builds both, because Safe 1.4.1 does not compare them.
2. Coinbase Wallet with a domain without `chainId`: untested. Until T5 passes, a wallet owner on Coinbase Wallet falls
   back to today's per-chain Safe transactions.
3. The next policy version and V4 remotes: does it fix the remote's identity at registration, or do new chains get
   siblings only? Plan, "V4 and owner changes", recommends siblings; it is a decision for the owner of the product.
