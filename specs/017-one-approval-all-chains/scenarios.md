# 017: Scenarios

Fork scenarios on Base, Monad and Ethereum at pinned blocks, unless a row says otherwise. Each cites the requirements it
accepts. Test code is written in the tasks, not here.

## Fixture

Three forks. On each, the same account: a Safe 1.4.1 with Safe7579, SmartSession, the shared signer with one passkey,
the module enabled, and one V4 session. Base is home, Ethereum is a sibling, Monad a design-C Safe. Variants add an
EOA owner, a factory signer, a threshold of 2 and the recovery module with one guardian.

## Authorization

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| OAS-01 | the fixture | one passkey assertion authorizes "add factory signer S, threshold 1" with three legs | each leg succeeds on its fork; the three owner states hash the same | OA-01, OA-02, OA-14 |
| OAS-02 | an EOA owner | the EOA signs the same typed data while its wallet is on Base | the three legs succeed | OA-02, OA-03, OA-21 |
| OAS-03 | threshold 2 (passkey and EOA) | one signature only / both signatures | refused on every leg / succeeds on every leg | OA-02 |
| OAS-04 | a valid authorization | the Base leg is sent to the Monad fork, or a leg names another Safe | refused | OA-03 |
| OAS-05 | a valid authorization | the submitter changes the owner, the threshold, a leg's nonce or the expiry | refused | OA-02, OA-05 |
| OAS-06 | a leg already executed | it is sent again; or the operation is sent for a Safe not listed | refused | OA-07, OA-03 |
| OAS-07 | an owner was added by an ordinary Safe transaction after signing | the leg is sent | refused | OA-04 |
| OAS-08 | the same owners in another order on one fork | the leg for that fork is sent | refused on that fork only | OA-04 |
| OAS-09 | an authorization past its expiry; one with a 25-hour window; one with `issuedAt` in the future; one with `validUntil < issuedAt` | sent | all refused | OA-06 |
| OAS-10 | a slot with `v` 1 (approved hash, even when approved), 2–26, 29–30 or above 30 | sent | refused | OA-02a |
| OAS-10b | a threshold-1 passkey signature whose contract-signature payload holds bytes that would read as `v` 1 at a later 65-byte offset | sent | succeeds: only the first `threshold` slots are read | OA-02a |
| OAS-14 | an "add owner" operation with a non-zero `other` or a non-empty engine | sent | refused | OA-05a |
| OAS-15 | an action string outside the closed list | sent | refused | OA-09 |
| OAS-16 | a policy contract that calls back into the module during `enableSessions` | set engine | the inner call is refused; the outer leg completes or reverts whole | OA-24 |
| OAS-11 | legs with a duplicate or unsorted chain id | sent | refused | OA-03 |
| OAS-12 | the Safe raised its module nonce | a pending leg is sent | refused | OA-08 |
| OAS-13 | a recovery finalized on Monad only, during a pending "remove owner" | the pending legs are sent | Base and Ethereum succeed, Monad refused; the operation shows partial and the signer is not shown removed while it owns the Monad Safe | OA-04b, OA-17, OA-18 |

## Operations

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| OAS-20 | the same owner list on each fork; three runs with the owner to remove at the head, in the middle and at the tail | "remove owner X, threshold 1" | each leg finds `prevOwner` on chain; the three forks end with the same list in the same order | OA-04a, OA-05, OA-09 |
| OAS-20b | two owners | "swap owner" and "change threshold" to 2 | both succeed on every fork; postconditions hold | OA-09, OA-23 |
| OAS-21 | the shared signer and a factory signer | "remove the shared signer" | succeeds with no `DELEGATECALL`; the factory signer still signs | OA-10, OA-16 |
| OAS-22 | a factory signer with the same key as the shared signer | the app prepares the add | refused before signing | OA-15 |
| OAS-23 | the factory signer not deployed on Ethereum | the relayer deploys it, then sends the leg | succeeds; same address on all three | OA-14 |
| OAS-24 | a recovery waits on Base and Monad, none on Ethereum | one authorization cancels it | cancelled on Base and Monad; the Ethereum leg succeeds with no call | OA-09, OA-23 |
| OAS-24b | the recovery module not enabled on Ethereum | "add guardian, guardian threshold 1" | the leg enables the pinned module, then adds the guardian; same guardian set on the three forks | OA-09, OA-10 |
| OAS-24c | one guardian | "remove guardian, guardian threshold 0" / a threshold of 0 with guardians left | succeeds / refused | OA-09 |
| OAS-25 | a V4 session on each fork | "set engine": the V4 session replaced by a new one | atomic on each fork; live ids are exactly the new one; with a failing enable, the old session stays | OA-12, OA-23 |
| OAS-25b | a set engine whose `engineData` does not hash to the signed value; one with a session on another validator; one with OwnableValidator threshold 0 or two signers; one with a key outside the signed list; one with an unlisted policy in `userOpPolicies`, in an action, or in `erc7739Policies`; one that enables an id already live; one that repeats an id | sent | all refused | OA-25, OA-25a |
| OAS-25c | a Safe that trusts the Rhinestone attester | set engine | after the leg, the Safe trusts only itself and has a live attestation of each listed policy and of the OwnableValidator with type 7; a policy it attested before is skipped, one it revoked is attested again; no attester other than the Safe can be set | OA-27 |
| OAS-26 | an active session and a signed, unsent ENABLE payload on one fork | Stop | both dead: no live id, and the ENABLE payload fails its nonce | OA-13 |
| OAS-26b | a variant with a V4 remote on Monad (no module) | Stop on the app | the screen lists the module legs and one owner transaction for the remote; stopped only when the three read back no live id | OA-29, OA-31 |
| OAS-26c | a pending set-engine authorization | the owner stops with an ordinary Safe transaction | the module nonce moved; the pending set engine is refused | OA-28 |
| OAS-26d | a Safe with no live session | Stop | the leg succeeds with no SmartSession call | OA-13 |
| OAS-27 | a call the module was not built for (arbitrary target, value, `DELEGATECALL`, unknown operation kind) | sent | refused | OA-09, OA-10 |
| OAS-28 | the module's bytecode | inspected | no owner, admin, pause, upgrade or self-destruct path; same code hash on the three forks | OA-11 |
| OAS-29 | the owner disables the module with an ordinary Safe transaction | a pending leg is sent | refused; the Safe works as before | OA-02, threats |

## Chains and the app

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| OAS-40 | an owner operation verified on Base and Monad, Ethereum not sent | the app reads its record | the operation shows partial, the removed signer is not shown removed | OA-17, OA-18 |
| OAS-41 | the Ethereum leg expired | the app asks again | one new approval with only the Ethereum leg | OA-06, OA-17 |
| OAS-42 | an owner change verified on every fork; a variant with a V4 remote on Monad | readiness | the sibling is announced again; the V4 remote is renewed by owner-move (funds home, new remote) with no approval | OA-19 |
| OAS-43 | Mamoru's Worker and operator off | the owner submits an exported authorization from a plain wallet | every leg succeeds | OA-22 |
| OAS-44 | a new account | sign-up | the module is in the setup; no migration step later | OA-20 |
| OAS-45 | an existing account | its next owner transaction on each chain | it also enables the module | OA-20 |
| OAS-46 | an account that added a second passkey after creation, no original owner removed | a new sibling is deployed on a fork | it starts with the original owners; one ordinary Safe transaction signed by the original passkey adds the new owner and enables the module; its owner state then equals the account's | plan, siblings |
| OAS-47 | an account created with two owners, one of them later removed | a new sibling is requested | the Worker refuses to deploy it | plan, siblings |
| OAS-48 | `ownersHash`, the digest and the leg encoding | computed in TypeScript and in Solidity for the same inputs | equal | OA-03, OA-04 |

## Infrastructure checks (live RPC, read only)

| Id | Check | Accepts |
|---|---|---|
| OAS-60 | known valid and invalid P-256 vectors against `0x100` on Base, Monad and Ethereum; never `eth_getCode(0x100)` | OA-14 |
| OAS-61 | `SafeWebAuthnSignerFactory`: same address, runtime code hash, `SINGLETON()` and `getSigner(x, y, verifiers)` on the three chains | OA-14 |
| OAS-62 | Safe7579, SmartSession, shared signer, `P256Verifier` and recovery module: same address and runtime code hash as pinned on the three chains; the recovery module's delay is 7 days on each | dependencies |
| OAS-64 | the canonical deterministic deployer has its known code on the three chains | OA-11 |
| OAS-63 | gas of each operation's leg, per chain | plan, "Cost" |

## Wallets (manual, recorded in `results/`)

| Id | Check | Accepts |
|---|---|---|
| OAS-80 | MetaMask, Rabby and Coinbase Wallet sign the typed data without a domain `chainId` while connected to Base, Monad and Ethereum; record what each shows | OA-21 |
| OAS-81 | a passkey on iOS Safari, macOS Safari, Android Chrome and a security key on desktop Chrome: count OS dialogs for "add passkey" | targets |
