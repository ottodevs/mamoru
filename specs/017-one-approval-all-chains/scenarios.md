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
| OAS-09 | an authorization past its expiry, and one asking for 25 hours | sent | both refused | OA-06 |
| OAS-10 | signatures with `v` 1 (approved hash) or `v` above 30 | sent | refused, even when the hash is approved | OA-02 |
| OAS-11 | legs with a duplicate or unsorted chain id | sent | refused | OA-03 |
| OAS-12 | the Safe raised its module nonce | a pending leg is sent | refused | OA-08 |
| OAS-13 | a recovery finalized on Monad only | the pending legs are sent | Base and Ethereum succeed, Monad refused | OA-04, OA-17 |

## Operations

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| OAS-20 | owners in different positions on each fork's list | "remove owner X, threshold 1" | each leg finds its own `prevOwner`; all three succeed | OA-05, OA-09 |
| OAS-21 | the shared signer and a factory signer | "remove the shared signer" | succeeds with no `DELEGATECALL`; the factory signer still signs | OA-10, OA-16 |
| OAS-22 | a factory signer with the same key as the shared signer | the app prepares the add | refused before signing | OA-15 |
| OAS-23 | the factory signer not deployed on Ethereum | the relayer deploys it, then sends the leg | succeeds; same address on all three | OA-14 |
| OAS-24 | a recovery waits on all three forks | one authorization cancels it | cancelled on all three | OA-09 |
| OAS-25 | a V4 session on each fork | "set engine": remove V4 session, enable a new one | atomic on each fork; with a failing enable, the old session stays | OA-09, OA-12 |
| OAS-26 | an active session and a signed, unsent ENABLE payload on one fork | Stop | both dead: the session reads back off, and the ENABLE payload fails its nonce | OA-13 |
| OAS-27 | a call the module was not built for (arbitrary target, value, `DELEGATECALL`, unknown operation kind) | sent | refused | OA-09, OA-10 |
| OAS-28 | the module's bytecode | inspected | no owner, admin, pause, upgrade or self-destruct path; same code hash on the three forks | OA-11 |

## Chains and the app

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| OAS-40 | an owner operation verified on Base and Monad, Ethereum not sent | the app reads its record | the operation shows partial, the removed signer is not shown removed | OA-17, OA-18 |
| OAS-41 | the Ethereum leg expired | the app asks again | one new approval with only the Ethereum leg | OA-06, OA-17 |
| OAS-42 | an owner change verified on every fork; a variant with a V4 remote on Monad | readiness | the sibling is announced again; the V4 remote is renewed by owner-move (funds home, new remote) with no approval | OA-19 |
| OAS-43 | Mamoru's Worker and operator off | the owner submits an exported authorization from a plain wallet | every leg succeeds | OA-22 |
| OAS-44 | a new account | sign-up | the module is in the setup; no migration step later | OA-20 |
| OAS-45 | an existing account | its next owner transaction on each chain | it also enables the module | OA-20 |

## Infrastructure checks (live RPC, read only)

| Id | Check | Accepts |
|---|---|---|
| OAS-60 | known valid and invalid P-256 vectors against `0x100` on Base, Monad and Ethereum; never `eth_getCode(0x100)` | OA-14 |
| OAS-61 | `SafeWebAuthnSignerFactory`: same address, runtime code hash, `SINGLETON()` and `getSigner(x, y, verifiers)` on the three chains | OA-14 |
| OAS-62 | Safe7579, SmartSession, shared signer and recovery module runtime code hashes equal the pinned ones on the three chains | dependencies |
| OAS-63 | gas of each operation's leg, per chain | plan, "Cost" |

## Wallets (manual, recorded in `results/`)

| Id | Check | Accepts |
|---|---|---|
| OAS-80 | MetaMask, Rabby and Coinbase Wallet sign the typed data without a domain `chainId` while connected to Base, Monad and Ethereum; record what each shows | OA-21 |
| OAS-81 | a passkey on iOS Safari, macOS Safari, Android Chrome and a security key on desktop Chrome: count OS dialogs for "add passkey" | targets |
