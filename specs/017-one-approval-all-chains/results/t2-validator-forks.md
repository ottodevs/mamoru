# 017 T2: the validator on forks

1 January 2027, revised the same day after two reviews (below). `contracts/owner-ops/src/Safe7579MultiChainValidator.sol`
on forks of Base (block 73,305,000), Monad (132,713,000) and Ethereum (26,678,000) in one test process, Foundry 1.7.1.
Anvil semantics, never a live chain: nothing is deployed. 54 tests, 54 pass: 40 in `MultiChainValidatorFork.t.sol`, 9 in
`MultiChainRevocationFork.t.sol`, 5 in `MultiChainValidatorErc7562Fork.t.sol`. Each runs on the three forks but one, the
trace checker's own test, which runs on Base.

**It works.** One passkey assertion or one wallet signature runs an operation on the three chains, through the deployed
Safe7579 v1.0.0 and EntryPoint v0.7, with sessions running beside it.

## What the reviews changed

The first version had no storage. Both reviewers refused it, one with a P1: a front that gets one blind prompt can sign an
operation for each of the next nonces in a window months away, and nothing we documented ended that approval. Later
operations and `incrementNonce` only moved on to its next leaf, and a reinstall brought it back.

The validator now has an epoch per account, in every leaf. Three ways to move it were considered:

| Way | Why not, or why |
|---|---|
| A counter | the tree pairs nonce n+k with epoch e+k: a hidden leaf follows every step |
| `revokeAll()` at the end of each operation's batch, from the last block's hash | the EntryPoint validates a whole bundle before it runs any of it, so two leaves of one approval pass together; a batch that fails undoes it; and its value is known one block ahead, up to 12 seconds on Ethereum |
| **In validation, from the operation's own signature** | a tree cannot hold its own signature's hash; it counts within the bundle and when the operation fails; no builder can forget it |

`revokeAll()` stays for the transactions that do not come through an approval.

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
| **The P1.** A hidden tree with 12 nonces, 90 days away, and a leaf for each of six guesses at the next epoch: alive before, and dead at every nonce after the next operation | `test_aHiddenTree_endsWithTheNextOperation` | OAS-12 |
| The same tree after `incrementNonce`: alive. After `revokeAll` in an ordinary Stop: dead | `test_aHiddenTree_outlivesIncrementNonce_andEndsWithRevokeAll` | OAS-12, OAS-26c in part |
| It also dies when the operation fails after validation | `test_aFailedOperationEndsItToo` | OAS-12, OAS-32 |
| Two operations of one approval on one chain: refused in one bundle and one after the other | `test_oneOperationPerChain_inOneBundleToo` | OAS-12b |
| An approval from before the install, or from before an uninstall: dead when the install calls `revokeAll`, alive when it does not | `test_install_endsWhatWasSignedBefore`, `test_uninstallAndReinstall` | OAS-12c |
| The limits: a tree signed when the next epoch was already known outlives that one change, and ends with the next operation | `test_revokeAll_canBeNamedOneBlockAhead`, `test_aTreeCanNameAnEarlierSignature` | OAS-12d |
| ERC-1271 always refuses | `test_neverSignsMessages` | OAS-31 |
| The account pays nothing and needs no deposit; anyone can send | `test_theSenderPaysTheGas`, `test_anyoneMaySend` | OA-22 |
| A sender that gives too little gas spends nothing (85 limits from 60,000 to 900,000: sent if and only if done); an operation that fails after validation has spent its nonce | `test_aStarvedCallSpendsNothing`, `test_aFailedExecutionSpendsTheApproval` | OAS-32, OAS-33 |
| Install in an existing account, both ways; the registry, its attesters and the threshold are the ones from before, slot by slot; uninstall | `test_install_*`, `test_uninstall` | OAS-29, OAS-45 in part |
| A new account with the validator in its setup, and the registry on again before the setup ends: one approval creates it on two chains and adds the signer on three | `test_newAccount_oneApprovalDeploysAndAddsASigner` | OAS-44 in part |
| Validation breaks no ERC-7562 rule checked, with the setup passkey, an added passkey and a wallet | `MultiChainValidatorErc7562Fork.t.sol` | OAS-34 |

The contract's only storage is `epochOf` (`forge inspect`), and its runtime code is 4,119 bytes.

## ERC-7562 with the epoch

The epoch is read and written in validation, in the slot `keccak256(account ‖ 0)`: storage associated with the account,
which STO-021 allows when the account exists. The trace has no violation with either passkey signer or a wallet. While an
operation creates its account, STO-022 asks for a staked factory; Safe's factory is not staked on any of the three chains
(`test_theSafeFactoryIsNotStaked`), so a public bundler refuses that one. It goes through `handleOps`.

## Mutations

Each change below was made alone to the contract, which was then built and run against the 49 fork tests. All 34 make at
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
| leaf taken from the signature | 29 | `test_aFailedExecutionSpendsTheApproval` |
| epoch is not in the leaf | 8 | `test_aFailedOperationEndsItToo` |
| an operation keeps the epoch | 5 | `test_aFailedOperationEndsItToo` |
| the epoch is a counter | 2 | `test_aHiddenTree_endsWithTheNextOperation` |
| the epoch is a hash of the last one | 2 | `test_aHiddenTree_endsWithTheNextOperation` |
| the epoch is the one of revokeAll | 2 | `test_aHiddenTree_endsWithTheNextOperation` |
| revokeAll does nothing | 5 | `test_aHiddenTree_outlivesIncrementNonce_andEndsWithRevokeAll` |
| revokeAll is a counter | 1 | `test_revokeAll_canBeNamedOneBlockAhead` |
| install resets the epoch | 1 | `test_uninstallAndReinstall` |
| uninstall resets the epoch | 1 | `test_uninstallAndReinstall` |
| layout is not checked | 5 | `test_refuses_aSignatureInsideAnother` |
| bits above the owner allowed | 1 | `test_refuses_bitsAboveTheOwner` |
| any place for a contract signature | 2 | `test_refuses_aSignatureInsideAnother` |
| any place for the second one | 1 | `test_thresholdTwo_twoPasskeys` |
| approved hash allowed | 1 | `test_refuses_malformedSignatures_withoutARevert` |
| eth_sign allowed | 1 | `test_refuses_ethSign` |
| bytes after the signatures allowed | 2 | `test_refuses_malformedSignatures_withoutARevert` |
| owner check failure passes | 18 | `test_aFailedOperationEndsItToo` |
| window is not signed | 1 | `test_refuses_aTamperedProofOrWindow` |
| until is not returned | 2 | `test_refuses_aCallerThatIsNotTheAccount` |
| after is not returned | 2 | `test_refuses_aCallerThatIsNotTheAccount` |
| ERC-1271 accepts | 1 | `test_neverSignsMessages` |
| chain id in the domain | 20 | `test_aFailedExecutionSpendsTheApproval` |

"The epoch is the one of `revokeAll`" is the second row of the table under "What the reviews changed", moved into
validation: the test that kills it names the next epoch one block ahead.

## Gas

The relayer's whole `handleOps` transaction (`--isolate`: cold, with intrinsic gas).

| Operation | Base | Monad fork | Ethereum |
|---|---:|---:|---:|
| Add a signer, passkey | 215,697 | 215,687 | 214,178 |
| Remove a signer, passkey | 171,162 | 171,172 | 169,685 |
| Remove one session, passkey | 238,054 | 238,056 | 236,864 |
| Add a signer, wallet | 167,572 | 167,582 | 166,098 |
| Add a signer, threshold 2 (passkey and wallet) | 206,948 | 206,938 | 205,441 |
| Add a signer, threshold 2 (two passkeys) | 232,964 | 232,954 | 231,444 |
| First operation of an account at epoch 0 (add, passkey) | 232,797 | | |
| Create the account and add a signer | | 1,198,735 | 1,197,222 |
| Install the validator in an existing account (once, with `revokeAll`) | 228,523 | 228,511 | 228,523 |
| Today: add a signer with a Safe transaction, passkey | 122,065 | 122,065 | 122,065 |

The epoch costs about 6,000 gas per operation, and 17,000 more the first time.

- **Monad's column is not Monad's price.** The fork runs Ethereum's gas schedule. Monad charges more for cold reads and
  bills the gas limit, so its real cost is higher and is not measured here.
- With `--isolate` the P-256 check runs in the precompile. A known vector sent to `0x100` by `eth_call` on
  1 January 2027 passes on the three live chains, and a wrong one returns nothing. Without `--isolate`, Foundry answers empty and the
  Solidity fallback runs: the same tests pass, at about 464,000 gas to add a signer on Base.

## What the tests do not show

- No live chain, no bundler. The ERC-7562 check applies OP-011, OP-012, OP-061 and STO-010/021 to a trace; it is not a
  bundler's own verdict, and OP-041 and the reputation rules are not in it.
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
