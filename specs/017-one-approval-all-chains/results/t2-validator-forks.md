# 017 T2: the validator on forks

1 January 2027. `contracts/owner-ops/src/Safe7579MultiChainValidator.sol` on forks of Base (block 73,305,000), Monad
(132,713,000) and Ethereum (26,678,000) in one test process, Foundry 1.7.1. Anvil semantics, never a live chain: nothing
is deployed. 40 tests, 40 pass, each on the three forks: 36 in `MultiChainValidatorFork.t.sol`, 4 in
`MultiChainValidatorErc7562Fork.t.sol` (one of them checks the checker, on Base only).

**It works.** One passkey assertion or one wallet signature runs an operation on the three chains, through the deployed
Safe7579 v1.0.0 and EntryPoint v0.7, with sessions running beside it.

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
| Threshold 2: one signature, or the same owner twice, is refused; both pass | `test_thresholdTwo` | OAS-03 |
| Different operations per chain under one approval | `test_oneApproval_differentOperations` | OA-05 |
| Sessions run before and after; the session key cannot approve | `test_sessionsKeepWorking`, `test_sessionKeyCannotApprove` | OAS-30 |
| Refused: another chain's operation, another account of the same owner, changed calls, gas or fee, a changed proof or window, a replay, a key that is not an owner | `test_refuses_*` | OAS-04, OAS-05, OAS-06 |
| Refused: outside the window, a window over a day, one that ends before it starts, "forever" | `test_refuses_outsideTheWindow`, `_aWindowThatIsNotBounded`, `_aSignedForever` | OAS-09 |
| Refused without a revert: empty, cut, padded or nested signatures, an approved hash (`v` 1), a proof over 10 levels | `test_refuses_malformedSignatures_withoutARevert`, `_aSignatureInsideAnother`, `test_proofDepth` | OAS-10 |
| A pending approval dies when its owner is removed, when another approval uses its nonce, or when the Safe raises the nonce; only lane 0 counts | `test_ownerRemovedElsewhere_*`, `test_aLaterApprovalVoidsAPendingOne`, `test_incrementNonceVoidsAPendingApproval`, `test_onlyLaneZero` | OAS-07, OAS-10c, OAS-12 |
| ERC-1271 always refuses | `test_neverSignsMessages` | OAS-31 |
| The account pays nothing and needs no deposit; anyone can send | `test_theSenderPaysTheGas`, `test_anyoneMaySend` | OA-22 |
| A sender that gives too little gas spends nothing; an operation that fails after validation has spent its nonce | `test_aStarvedCallSpendsNothing`, `test_aFailedExecutionSpendsTheApproval` | OAS-32, OAS-33 |
| Install in an existing account, both ways; uninstall | `test_install_*`, `test_uninstall` | OAS-29, OAS-45 in part |
| A new account with the validator in its setup: one approval creates it on two chains and adds the signer on three | `test_newAccount_oneApprovalDeploysAndAddsASigner` | OAS-44 in part |
| Validation breaks no ERC-7562 rule checked, with the setup passkey, an added passkey and a wallet | `MultiChainValidatorErc7562Fork.t.sol` | OAS-34 |

The contract has no storage (`forge inspect`) and 3,566 bytes of runtime code. 19 mutations of it (each check removed or
weakened, one at a time) all make a test fail. Four survived earlier versions of the suite; the tests for "forever", the
proof's depth and length, and a signature nested in another came from them.

## Gas

The relayer's whole `handleOps` transaction (`--isolate`: cold, with intrinsic gas).

| Operation | Base | Monad fork | Ethereum |
|---|---:|---:|---:|
| Add a signer, passkey | 209,548 | 209,558 | 208,068 |
| Remove a signer, passkey | 165,045 | 165,055 | 163,565 |
| Remove one session, passkey | 233,180 | 233,188 | 231,979 |
| Add a signer, wallet | 161,888 | 161,886 | 160,411 |
| Add a signer, threshold 2 (passkey and wallet) | 200,792 | 200,782 | 199,282 |
| Create the account and add a signer | | 1,110,289 | 1,108,785 |
| Install the validator in an existing account (once) | 203,869 | 203,869 | 203,869 |
| Today: add a signer with a Safe transaction, passkey | 122,053 | 122,053 | 122,041 |

- **Monad's column is not Monad's price.** The fork runs Ethereum's gas schedule. Monad charges more for cold reads and
  bills the gas limit, so its real cost is higher and is not measured here.
- With `--isolate` the P-256 check runs in the precompile. A known vector sent to `0x100` by `eth_call` on
  1 January 2027 passes on the three live chains, and a wrong one returns nothing. Without `--isolate`, Foundry answers empty and the
  Solidity fallback runs: the same tests pass, at about 474,000 gas to add a signer on Base.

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
forge test -j 1 --match-path test/MultiChainValidatorErc7562Fork.t.sol -vvv \
  --gas-limit 9000000000000 --memory-limit 8589934592
```

Foundry from `nix shell nixpkgs#foundry` (1.10 refuses a Monad fork next to an Ethereum one). The default Ethereum
endpoint changed from T1's: that one no longer serves the pinned block. The fixture sets the clock on every fork switch,
because with tests in parallel a time set earlier was sometimes lost.
