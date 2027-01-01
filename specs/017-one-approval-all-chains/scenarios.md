# 017: Scenarios

Fork scenarios on Base, Monad and Ethereum at pinned blocks, unless a row says otherwise. Each cites the requirements it
accepts. Test code is written in the tasks, not here.

**r2.** The approval is now checked by a validator (spec, "Decision"). `contracts/owner-ops/test/MultiChainValidatorFork.t.sol`
accepts the rows marked ✓; [`results/t2-validator-forks.md`](results/t2-validator-forks.md) names the test of each. The
rows that described only the closed-list module are gone: OAS-08, OAS-11, OAS-14, OAS-15, OAS-16, OAS-20b, OAS-24b,
OAS-24c, OAS-25b, OAS-27.

## Fixture

Three forks. On each, the same account: a Safe 1.4.1 with Safe7579, SmartSession, the shared signer with one passkey,
the validator installed, and one V4 session. Base is home, Ethereum is a sibling, Monad a design-C Safe. Variants add an
EOA owner, a factory signer, a threshold of 2 and the recovery module with one guardian.

The tests behind the ticks use a stand-in for the V4 session: a live SmartSession session on a `Counter` whose policy
accepts every call. They show that sessions and approvals run side by side, not that a real V4 session does: that is T3.

## Authorization

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| OAS-01 ✓ | the fixture | one passkey assertion authorizes "add factory signer S, threshold 1" with three legs | each leg succeeds on its fork; S is an owner on the three | OA-01, OA-02, OA-14 |
| OAS-02 ✓ | an EOA owner | the EOA signs the same typed data while its wallet is on Base | the three legs succeed | OA-02, OA-03, OA-21 |
| OAS-03 ✓ | threshold 2 (passkey and EOA) | one signature only / both signatures | refused on every leg / succeeds on every leg | OA-02 |
| OAS-04 ✓ | a valid authorization | the Base leg is sent to the Monad fork, or a leg names another Safe | refused | OA-03 |
| OAS-05 ✓ | a valid approval | the submitter changes the calls, a gas limit, the fee, the proof or the window | refused | OA-02, OA-03a |
| OAS-06 ✓ | a leg already executed | it is sent again; or the operation is sent for a Safe not listed | refused | OA-07, OA-03 |
| OAS-07 ✓ | the approving owner was removed by an ordinary Safe transaction after signing | the leg is sent | refused | OA-04b |
| OAS-09 ✓ | an approval before or past its window; one with a window over 24 hours; one with `validUntil` 0, alone or with `validAfter` 0; one with `validUntil < validAfter` | sent | all refused; a window of exactly 24 hours runs at both ends | OA-06 |
| OAS-10 ✓ | a slot with `v` 1, even when the hash is approved on the Safe, or `v` 31 or 32; bits above the owner's address; bytes before, between or after the signatures; no signatures; a cut or too deep proof | sent | refused, without a revert; the Safe itself takes several of them | OA-02a |
| OAS-10c ✓ | the same signed operation on another lane; a second approval with a nonce that another one used | sent | refused | OA-07 |
| OAS-12 ✓ | a hidden tree: an operation for each of the next 12 nonces, in a window 90 days away, and one for each guess at the next epoch | an approved operation lands, or fails after validation; or the Safe calls `revokeAll` in a Stop | nothing of the tree runs, at any nonce; with `incrementNonce` alone, the next one runs | OA-08, OA-35 |
| OAS-12b ✓ | two operations of one approval for the same chain | sent in one bundle; sent one after the other | the bundle is refused; the second is refused | OA-08 |
| OAS-12c ✓ | an approval signed before the install; one signed before an uninstall | installed again, with and without `revokeAll` | refused with it; runs without it | OA-08, OA-35 |
| OAS-12d ✓ | a tree signed when the next epoch was already known (one block before `revokeAll`, or after another signed operation) | both land | it runs, and the next operation ends it | OA-08 |
| OAS-12f ✓ | a pending leg, and the owner's ordinary Stop, owner change or uninstall with `revokeAll` | a stranger puts both in one bundle, the owner's transaction first | the leg validates and its calls do not run; the same leg without its first call runs; after an owner change without `revokeAll` the leg runs. `revokeAll` first or last in the Stop's batch gives the same | OA-28, OA-35, OA-38 |
| OAS-12g ✓ | an operation with a wrong key, layout, proof or window, given to the validator directly; a good one sent before and after its window | refused | the epoch and the nonce are the same, and the good one runs in its window | OA-07, OA-08 |
| OAS-12h ✓ | a passkey approval | the sender lands it with the twin of its P-256 signature | it runs, and the epoch is not the one the app could compute | OA-08a |
| OAS-12i ✓ | `revokeAll` | called by the account | its count goes up by one, no other account's does, and the event names the account, the count and the epoch | OA-11 |
| OAS-12e ✓ | an operation with another validator's nonce, or from another account at the same epoch | given to the validator directly | refused | OA-02, OA-07 |
| OAS-13 | a pending "remove owner", and the owner who approved it removed on Monad only, by an ordinary Safe transaction made in another app | the legs are sent after that | Base and Ethereum succeed, Monad refused; the operation shows partial and the signer is not shown removed while it owns the Monad Safe | OA-04b, OA-17, OA-18 |
| OAS-13b | a recovery waits on Monad only; a variant where a chain's recovery module has a delay of a day or less | the owner asks for any approval on any chain; one prepared before the recovery started is signed after | refused at preparation, before the prompt and before the signature is stored; only the cancel is prepared. In the variant no approval is prepared | OA-04b |
| OAS-13c | a recovery waits on one chain and a session is live | Stop | one ordinary Safe transaction per chain, each with `revokeAll` first; no approval | OA-04b, OA-28, OA-35 |
| OAS-13d | a cancel leg pending when the recovery can be finalized | a stranger finalizes and lands the leg in one bundle, the finalize first | the leg validates, its batch reverts, and the new owners stay as the recovery set them | OA-04b |

## Operations

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| OAS-20 | owner lists in a different order on each fork | "remove owner X, threshold 1" | each leg carries its chain's `prevOwner`; X is an owner nowhere | OA-05 |
| OAS-21 ✓ | the shared signer and a factory signer | "remove the shared signer" | succeeds with no `DELEGATECALL`; the factory signer still signs | OA-16 |
| OAS-22 | a factory signer with the same key as the shared signer | the app prepares the add | refused before signing | OA-15 |
| OAS-23 ✓ | the factory signer not deployed on one chain (in the tests Monad, which also lacks the factory: they replay its creation first) | the relayer deploys it, then sends the leg | succeeds; same address on all three | OA-14 |
| OAS-24 | a recovery waits on Base and Monad, none on Ethereum | one authorization cancels it | cancelled on Base and Monad; Ethereum gets no leg | OA-04b, OA-23 |
| OAS-25 | a V4 session on each fork | "set engine": the V4 session replaced by a new one | atomic on each fork; live ids are exactly the new one; with a failing enable, the old session stays | OA-12, OA-23 |
| OAS-25c | a Safe that trusts the Rhinestone attester | set engine | after the leg, the Safe trusts only itself and has a live attestation of each listed policy and of the OwnableValidator with type 7 | OA-27 |
| OAS-26 | an active session and a signed, unsent ENABLE payload on one fork | Stop | both dead: no live id, and the ENABLE payload fails its nonce | OA-13 |
| OAS-26b | a variant with a V4 remote on Monad (no validator) | Stop on the app | the screen lists the legs and one owner transaction for the remote; stopped only when the three read back no live id | OA-29, OA-31 |
| OAS-26c | a pending set-engine authorization | the owner stops with an ordinary Safe transaction; the set engine lands after it, after it in the same bundle, just before it, or never | after: refused, the epoch changed. In the same bundle: it reverts. Just before: it runs, and the Stop removes its session ids too. In every case no session is live at the end | OA-28, OA-38 |
| OAS-26d | a Safe with no live session | Stop | the leg succeeds with no SmartSession call | OA-13 |
| OAS-28 ✓ | the validator's bytecode | inspected | no storage but the epoch and the count, no owner, admin, pause or upgrade path; same code and address on the three forks | OA-11 |
| OAS-29 ✓ | the owner uninstalls the validator with an ordinary Safe transaction | a pending leg is sent; a session operation is sent | the first is refused, the second runs | OA-02, threats |
| OAS-30 ✓ | a session key's signature, in either form | sent as an approval | refused; and sessions run before and after an approval | OA-02 |
| OAS-31 ✓ | an approval's signature given to ERC-1271 | `isValidSignature` | refused | OA-33 |
| OAS-32 ✓ | an operation that validates and then fails | sent | none of its calls takes effect; the nonce and the epoch are spent, so the same approval cannot run again | OA-07 |
| OAS-33 ✓ | a sender that gives too little gas | sent | the transaction reverts and the approval still works | OA-07 |
| OAS-34 ✓ | a validation with a passkey in the setup, an added passkey and a wallet | traced | no ERC-7562 violation | OA-34 |

## Chains and the app

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| OAS-40 | an owner operation verified on Base and Monad, Ethereum not sent | the app reads its record | the operation shows partial, the removed signer is not shown removed | OA-17, OA-18 |
| OAS-41 | the Ethereum leg expired | the app asks again | one new approval with only the Ethereum leg | OA-06, OA-17 |
| OAS-42 | an owner change verified on every fork; a variant with a V4 remote on Monad | readiness | the sibling is announced again; the V4 remote is renewed by owner-move (funds home, new remote) with no approval | OA-19 |
| OAS-43 | Mamoru's Worker and operator off | the owner submits an exported authorization from a plain wallet | every leg succeeds | OA-22 |
| OAS-44 | a new account | sign-up | the validator is in the setup; no migration step later | OA-20 |
| OAS-45 | an existing account | its next owner transaction on each chain | it also installs the validator (the install batch itself: T2) | OA-20 |
| OAS-46 | an account that added a second passkey after creation, no original owner removed | a new sibling is deployed on a fork | it starts with the original owners; one ordinary Safe transaction signed by the original passkey adds the new owner and enables the module; its owner state then equals the account's | plan, siblings |
| OAS-47 | an account created with two owners, one of them later removed | a new sibling is requested | the Worker refuses to deploy it | plan, siblings |
| OAS-48 | the leaves, the root, the digest and the signature bytes | computed in TypeScript and in Solidity for the same inputs | equal | OA-03, OA-03a |
| OAS-49 | an operation without its first call, or with it second, in a batch that goes on after a failure, as a `DELEGATECALL`, or with another chain's count; an ordinary Stop whose `revokeAll` is a `DELEGATECALL` or goes to an address with no code; a session or a policy that names the validator as a target; a module that is not on the list the app installs | given to the Worker (`checkOwnerOp`, `checkBuilt`) | refused | OA-35, OA-38, OA-39 |
| OAS-50 | an account made without an approval; a variant where an operation signed for epoch 0 landed before its first `revokeAll` and added a module | the first `revokeAll` lands | the app reads the EntryPoint's nonce for the validator (lane 0) and reads back owners, modules, validators and fallback handler; money goes there only when the nonce is 0 and the rest is what the setup and that transaction left, so not in the variant | OA-35 |

## Infrastructure checks (live RPC, read only)

| Id | Check | Accepts |
|---|---|---|
| OAS-60 | known valid and invalid P-256 vectors against `0x100` on Base, Monad and Ethereum; never `eth_getCode(0x100)` | OA-14 |
| OAS-61 | `SafeWebAuthnSignerFactory`: same address, runtime code hash, `SINGLETON()` and `getSigner(x, y, verifiers)` on the three chains | OA-14 |
| OAS-62 | Safe7579, SmartSession, shared signer, `P256Verifier` and recovery module: same address and runtime code hash as pinned on the three chains; the recovery module's delay is 7 days on each | dependencies |
| OAS-64 | the canonical deterministic deployer has its known code on the three chains | OA-11 |
| OAS-63 ✓ | gas of each operation's leg, per chain | plan, "Cost" |

## Wallets (manual, recorded in `results/`)

| Id | Check | Accepts |
|---|---|---|
| OAS-80 | MetaMask, Rabby and Coinbase Wallet sign the typed data without a domain `chainId` while connected to Base, Monad and Ethereum; record what each shows | OA-21 |
| OAS-81 | a passkey on iOS Safari, macOS Safari, Android Chrome and a security key on desktop Chrome: count OS dialogs for "add passkey" | targets |
