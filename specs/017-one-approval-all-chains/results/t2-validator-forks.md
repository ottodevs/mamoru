# 017 T2: the validator on forks

1 January 2027, revised the same day after three rounds of review (below). `contracts/owner-ops/src/Safe7579MultiChainValidator.sol`
on forks of Base (block 73,305,000), Monad (132,713,000) and Ethereum (26,678,000) in one test process, Foundry 1.7.1.
Anvil semantics, never a live chain: nothing is deployed. 64 tests, 64 pass: 40 in `MultiChainValidatorFork.t.sol`, 19 in
`MultiChainRevocationFork.t.sol`, 5 in `MultiChainValidatorErc7562Fork.t.sol`. Each runs on the three forks but one, the
trace checker's own test, which runs on Base.

**It works.** One passkey assertion or one wallet signature runs an operation on the three chains, through the deployed
Safe7579 v1.0.0 and EntryPoint v0.7, with sessions running beside it.

## What the reviews changed

### Round 1: an approval that nothing ended

The first version had no storage. Both reviewers refused it, one with a P1: a front that gets one blind prompt can sign an
operation for each of the next nonces in a window months away, and nothing we documented ended that approval. Later
operations and `incrementNonce` only moved on to its next leaf, and a reinstall brought it back.

The validator now has an epoch per account, in every leaf. Three ways to move it were considered:

| Way | Why not, or why |
|---|---|
| A counter | the tree pairs nonce n+k with epoch e+k: a hidden leaf follows every step |
| `revokeAll()` at the end of each operation's batch, from the last block's hash | the EntryPoint validates a whole bundle before it runs any of it, so two leaves of one approval pass together; a batch that fails undoes it; and its value is known one block ahead |
| **In validation, from the operation's own signature** | a tree cannot hold its own signature's hash; it counts within the bundle and when the operation fails; no builder can forget it |

`revokeAll()` stays for the transactions that do not come through an approval.

### Round 2: a leg that was already validated

One reviewer passed the epoch. The other refused it with a P1: the epoch is read in validation, and the EntryPoint validates
a whole bundle before it runs any of it. A stranger sends an operation of their own that runs the owner's ordinary Stop, and
after it, in the same bundle, a pending leg that starts the engine.

It reproduced on the forks: the Stop succeeded, `revokeAll` ran, and then the engine started. The same happens after an
owner change and after an uninstall.

The account now has a count that only `revokeAll` raises, and the first call of every operation the app builds is
`requireNotRevoked(count)`. After a `revokeAll` it reverts and the leg's calls with it
(`test_aStop_endsAValidatedLeg`, `test_anOwnerChange_endsAValidatedLeg`, `test_anUninstall_endsAValidatedLeg`). In each test the
same leg without that call still runs, so the call is what stops it. Three limits:

- It gives nobody a new authority and takes none away: a hidden leg that leaves the call out can still run after a Stop.
- A recovery, or an owner change or an uninstall made in another app, does not call `revokeAll` and does not raise the count.
  The second test shows it for an owner change.
- A leg that lands just before an ordinary Stop runs. The Stop has to undo it (OA-28), which T3 tests.

### Round 3: no change to the contract

Both reviewers passed it. The tests now tie each failure to the first call. Safe7579 answers `ExecutionFailed()` for a batch that
reverts and drops the reason, so the EntryPoint's event cannot show `Revoked(c, c + 1)`. The tests read the leg's own calls
instead: the Safe asked for count `c`, the validator read `c + 1` and reverted, the Safe made no call after that, and the same
question asked directly reverts with `Revoked(c, c + 1)`. `revokeAll` is also tested first in the batch, where the app puts it,
for a Stop and for an install.

## Fixture

A Safe 1.4.1 made the way production makes it (launchpad `addSafe7579`, shared signer configured with a passkey,
SmartSession with one live session), at the same address on the three forks. The validator is deployed with CREATE2 at one
address and installed by an ordinary owner transaction. Monad has no passkey signer factory (T0), so the test replays its
canonical creation there. The session's policy says yes to one call: its limits are not what these tests are about.

## What was proven

| What | Tests | Scenarios |
|---|---|---|
| One passkey approval adds a signer on the three chains; one removes a signer, approved by the one just added | `test_onePasskeyApproval_addsASigner`, `_removesASigner` | OAS-01, OAS-21, OAS-23 |
| The same with a wallet's signature | `test_oneWalletSignature_addsAndRemoves` | OAS-02 |
| One approval removes the session on the three chains | `test_onePasskeyApproval_stopsTheSession` | OAS-26 in part |
| Threshold 2: one signature, or the same owner twice, is refused; a passkey and a wallet pass, and two passkeys pass | `test_thresholdTwo`, `test_thresholdTwo_twoPasskeys` | OAS-03 |
| Different operations per chain under one approval | `test_oneApproval_differentOperations` | OA-05 |
| Sessions run before and after; the session key cannot approve | `test_sessionsKeepWorking`, `test_sessionKeyCannotApprove` | OAS-30 |
| Refused: another chain's operation, another account of the same owner, changed calls, gas or fee, a changed proof or window, a replay, a key that is not an owner | `test_refuses_*` | OAS-04, OAS-05, OAS-06 |
| Refused: outside the window, a window over a day, one that ends before it starts, "forever"; a window of exactly a day runs at both ends | `test_refuses_outsideTheWindow`, `_aWindowThatIsNotBounded`, `_aSignedForever`, `test_theEdgesOfTheWindow` | OAS-09 |
| Refused without a revert: empty, cut or padded signatures, an approved hash (`v` 1), a proof over 10 levels. Refused although the Safe itself takes them: `eth_sign` (`v` 31 or 32), bits above the owner's address, a signature nested in another, two contract signatures in another order or with a gap | `test_refuses_malformedSignatures_withoutARevert`, `_ethSign`, `_bitsAboveTheOwner`, `_aSignatureInsideAnother`, `test_proofDepth`, `test_thresholdTwo_twoPasskeys` | OAS-10 |
| The contract itself refuses another validator's nonce and another account's operation | `test_refuses_anotherValidatorsNonce`, `_aCallerThatIsNotTheAccount` | OAS-12e |
| A pending approval dies when its owner is removed or when another approval lands; only lane 0 counts | `test_ownerRemovedElsewhere_*`, `test_aLaterApprovalVoidsAPendingOne`, `test_onlyLaneZero` | OAS-07, OAS-10c |
| **The P1.** A hidden tree with 12 nonces, 90 days away, and a leaf for each of eight guesses at the next epoch (the hash and the root of the honest operation among them): alive before, and dead at every nonce after the next operation | `test_aHiddenTree_endsWithTheNextOperation` | OAS-12 |
| The same tree after `incrementNonce`: alive. After `revokeAll` in an ordinary Stop: dead | `test_aHiddenTree_outlivesIncrementNonce_andEndsWithRevokeAll` | OAS-12, OAS-26c in part |
| It also dies when the operation fails after validation | `test_aFailedOperationEndsItToo` | OAS-12, OAS-32 |
| Two operations of one approval on one chain: refused in one bundle and one after the other | `test_oneOperationPerChain_inOneBundleToo` | OAS-12b |
| An approval from before the install, or from before an uninstall: dead when the install calls `revokeAll`, first or last in its batch, alive when it does not | `test_install_endsWhatWasSignedBefore`, `test_uninstallAndReinstall` | OAS-12c |
| The limits: a tree signed when the next epoch was already known outlives that one change, and ends with the next operation | `test_revokeAll_canBeNamedOneBlockAhead`, `test_aTreeCanNameAnEarlierSignature` | OAS-12d |
| **The second P1.** An ordinary Stop, owner change or uninstall, then a leg validated before it, in one bundle of a stranger: the leg's calls do not run; without their first call they do | `test_aStop_endsAValidatedLeg`, `test_aStopWithRevokeAllFirst_endsAValidatedLeg`, `test_anOwnerChange_endsAValidatedLeg`, `test_anUninstall_endsAValidatedLeg` | OAS-12f, OAS-26c in part |
| `requireNotRevoked` takes the caller's own count and no other, and operations do not change it; `revokeAll` raises it by one and announces it | `test_requireNotRevoked_takesOneCount`, `test_revokeAll_isAnnounced`, `_isTheCallersOwn` | OAS-12i |
| An owner contract whose signature is the same bytes every time still cannot sign a tree that runs twice | `test_aFixedSignature_cannotChainATree` | OAS-12 |
| A refused validation changes nothing, seen without the EntryPoint's revert; sent early or late, an operation keeps its epoch and nonce and runs in its window | `test_aRefusedValidation_changesNothing`, `test_earlyOrLate_changesNothing` | OAS-12g |
| The sender can change the next epoch with the twin of a P-256 signature | `test_theSenderCanChangeTheNextEpoch` | OAS-12h |
| ERC-1271 always refuses | `test_neverSignsMessages` | OAS-31 |
| The account pays nothing and needs no deposit; anyone can send | `test_theSenderPaysTheGas`, `test_anyoneMaySend` | OA-22 |
| A sender that gives too little gas spends nothing (85 limits from 60,000 to 900,000: sent if and only if done); an operation that fails after validation has spent its nonce | `test_aStarvedCallSpendsNothing`, `test_aFailedExecutionSpendsTheApproval` | OAS-32, OAS-33 |
| Install in an existing account, both ways; the registry, its attesters and the threshold are the ones from before, slot by slot; uninstall | `test_install_*`, `test_uninstall` | OAS-29, OAS-45 in part |
| A new account with the validator in its setup, and the registry on again before the setup ends: one approval creates it on two chains and adds the signer on three | `test_newAccount_oneApprovalDeploysAndAddsASigner` | OAS-44 in part |
| Validation breaks no ERC-7562 rule checked, with the setup passkey, an added passkey and a wallet | `MultiChainValidatorErc7562Fork.t.sol` | OAS-34 |

The contract's only storage is `epochOf` and `revocationsOf` (`forge inspect`), and its runtime code is 4,422 bytes.

## `blockhash` on live Monad

`revokeAll` needs the last block's hash to be real. Read with `eth_call` on 1 January 2027 (no transaction): a creation-style
call that returns `blockhash(block.number - 1)`, at Monad block 135,917,476, gives
`0x25d3cf21adf9e539e01000278a06d1c617f0bdfacea4e9340014e5ef8563e954`, which is the hash `eth_getBlockByNumber` gives for block
135,917,475. Base and Ethereum also return a hash that is not zero.

## ERC-7562 with the epoch

The count is not read in validation. The epoch is read and written there, in the slot `keccak256(account ‖ 0)`: storage associated with the account,
which STO-021 allows when the account exists. The trace has no violation with either passkey signer or a wallet. While an
operation creates its account, STO-022 asks for a staked factory; Safe's factory is not staked on any of the three chains
(`test_theSafeFactoryIsNotStaked`), so a public bundler refuses that one. It goes through `handleOps`.

## Mutations

Each change below was made alone to the contract, which was then built and run against the 59 fork tests. All 48 make at
least one fail.

| Change | Tests that fail | One of them |
|---|---:|---|
| sender is not checked | 1 | `test_refuses_aCallerThatIsNotTheAccount` |
| short signature is not checked | 1 | `test_refuses_malformedSignatures_withoutARevert` |
| any lane | 1 | `test_onlyLaneZero` |
| any validator's nonce | 1 | `test_refuses_anotherValidatorsNonce` |
| no depth limit | 1 | `test_proofDepth` |
| depth limit one lower | 1 | `test_proofDepth` |
| proof length is not checked | 1 | `test_proofDepth` |
| until 0 allowed | 1 | `test_refuses_aSignedForever` |
| until before after allowed | 2 | `test_refuses_aWindowThatIsNotBounded` |
| no window limit | 1 | `test_refuses_aWindowThatIsNotBounded` |
| window limit one lower | 1 | `test_theEdgesOfTheWindow` |
| leaf taken from the signature | 38 | `test_aFailedExecutionSpendsTheApproval` |
| epoch is not in the leaf | 9 | `test_aFailedOperationEndsItToo` |
| an operation keeps the epoch | 6 | `test_aFailedOperationEndsItToo` |
| the epoch is a counter | 2 | `test_aHiddenTree_endsWithTheNextOperation` |
| the epoch is a hash of the last one | 2 | `test_aHiddenTree_endsWithTheNextOperation` |
| the epoch is the one of revokeAll | 2 | `test_aHiddenTree_endsWithTheNextOperation` |
| revokeAll does nothing | 11 | `test_aHiddenTree_outlivesIncrementNonce_andEndsWithRevokeAll` |
| revokeAll is a counter | 2 | `test_revokeAll_canBeNamedOneBlockAhead` |
| revokeAll keeps the epoch | 6 | `test_aHiddenTree_outlivesIncrementNonce_andEndsWithRevokeAll` |
| revokeAll does not raise the count | 8 | `test_aStopWithRevokeAllFirst_endsAValidatedLeg` |
| revokeAll is silent | 1 | `test_revokeAll_isAnnounced` |
| the event has no epoch | 1 | `test_revokeAll_isAnnounced` |
| the call takes any count | 5 | `test_aStopWithRevokeAllFirst_endsAValidatedLeg` |
| the call takes an older count | 5 | `test_aStopWithRevokeAllFirst_endsAValidatedLeg` |
| the call takes a later count | 1 | `test_requireNotRevoked_takesOneCount` |
| an operation raises the count | 29 | `test_aHiddenTree_endsWithTheNextOperation` |
| install resets the count | 1 | `test_uninstallAndReinstall` |
| uninstall resets the count | 2 | `test_anUninstall_endsAValidatedLeg` |
| a refused validation moves the epoch | 1 | `test_aRefusedValidation_changesNothing` |
| the epoch is a hash with the operation's hash | 2 | `test_aHiddenTree_endsWithTheNextOperation` |
| the epoch is a hash with the root | 2 | `test_aHiddenTree_endsWithTheNextOperation` |
| the epoch is a hash with the owners' signatures | 2 | `test_aFixedSignature_cannotChainATree` |
| install resets the epoch | 2 | `test_install_endsWhatWasSignedBefore` |
| uninstall resets the epoch | 1 | `test_uninstallAndReinstall` |
| layout is not checked | 6 | `test_aRefusedValidation_changesNothing` |
| bits above the owner allowed | 1 | `test_refuses_bitsAboveTheOwner` |
| any place for a contract signature | 2 | `test_refuses_aSignatureInsideAnother` |
| any place for the second one | 1 | `test_thresholdTwo_twoPasskeys` |
| approved hash allowed | 1 | `test_refuses_malformedSignatures_withoutARevert` |
| eth_sign allowed | 1 | `test_refuses_ethSign` |
| bytes after the signatures allowed | 3 | `test_aRefusedValidation_changesNothing` |
| owner check failure passes | 20 | `test_aFailedOperationEndsItToo` |
| window is not signed | 2 | `test_aRefusedValidation_changesNothing` |
| until is not returned | 3 | `test_earlyOrLate_changesNothing` |
| after is not returned | 3 | `test_earlyOrLate_changesNothing` |
| ERC-1271 accepts | 1 | `test_neverSignsMessages` |
| chain id in the domain | 27 | `test_aFailedExecutionSpendsTheApproval` |

"The epoch is the one of `revokeAll`" is the second row of the table under "Round 1", moved into
validation: the test that kills it names the next epoch one block ahead.

## Gas

The relayer's whole `handleOps` transaction (`--isolate`: cold, with intrinsic gas).

| Operation | Base | Monad fork | Ethereum |
|---|---:|---:|---:|
| Add a signer, passkey | 237,992 | 237,982 | 236,480 |
| Remove a signer, passkey | 193,508 | 193,486 | 191,987 |
| Remove one session, passkey | 255,900 | 255,892 | 254,700 |
| Add a signer, wallet | 189,905 | 189,895 | 188,409 |
| Remove a signer, wallet | 167,448 | 167,458 | 165,962 |
| Add a signer, threshold 2 (passkey and wallet) | 229,228 | 229,238 | 227,738 |
| Add a signer, threshold 2 (two passkeys) | 255,244 | 255,234 | 253,755 |
| First operation of an account at epoch 0 (add, passkey) | 255,080 | | |
| Create the account and add a signer | | 1,218,576 | 1,217,052 |
| Install the validator in an existing account (once, with `revokeAll`) | 252,469 | 252,469 | 252,457 |
| Today: add a signer with a Safe transaction, passkey | 122,065 | 122,065 | 122,053 |

The epoch costs about 6,000 gas per operation, and 17,000 more the first time. The first call (`requireNotRevoked`) costs
about 22,000: 2,483 for the check, the rest because Safe7579 runs a batch in place of a single call.

- **Monad's column is not Monad's price.** The fork runs Ethereum's gas schedule. Monad charges more for cold reads and
  bills the gas limit, so its real cost is higher and is not measured here.
- With `--isolate` the P-256 check runs in the precompile. A known vector sent to `0x100` by `eth_call` on
  1 January 2027 passes on the three live chains, and a wrong one returns nothing. Without `--isolate`, Foundry answers empty and the
  Solidity fallback runs: the same tests pass, at about 464,000 gas to add a signer on Base.

## What the tests do not show

- No live chain, no bundler. The ERC-7562 check applies OP-011, OP-012, OP-061 and STO-010/021 to a trace; it is not a
  bundler's own verdict, and OP-041 and the reputation rules are not in it.
- A recovery in the same bundle as a pending leg: the owner change without `revokeAll` stands for it.
- A leg that lands just before an ordinary Stop, and a cancel that runs after a finalize (T3).
- The Worker's refusals (OA-04b, OA-35, OA-38, OA-39): they are T6, and no code here checks them.
- Set engine with a real V4 session, a signed ENABLE payload, and recovery through an approval (T3).
- What MetaMask, Rabby and Coinbase Wallet show for this typed data, or whether they sign it without a `chainId` (T5).
- The hostile registration of the plan ("Installing the validator") was read in the registry's code, not run.
- The setup contract of new accounts here is a test helper, not the production one (T4b).

## Running them

```sh
cd contracts/owner-ops && ./install.sh
forge test --isolate --match-path test/MultiChainValidatorFork.t.sol -vv
forge test --isolate --match-path test/MultiChainRevocationFork.t.sol
forge test -j 1 --match-path test/MultiChainValidatorErc7562Fork.t.sol -vvv \
  --gas-limit 9000000000000 --memory-limit 8589934592
```

Foundry from `nix shell nixpkgs#foundry` (1.10 refuses a Monad fork next to an Ethereum one). The default Ethereum
endpoint changed from T1's: that one no longer serves the pinned block. The fixture sets the clock on every fork switch,
because with tests in parallel a time set earlier was sometimes lost. Run one
`forge` at a time: two over the same RPC cache failed six tests once, and the same six passed alone.
