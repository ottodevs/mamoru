# MamoruActionPolicyV5: what changes against V3 (otto/mamoru#410)

Scope: `src/MamoruActionPolicyV5.sol`, with `MamoruV5Depth` (created by V5's constructor) and V3's own `MamoruV3Routes`. Not deployed and not audited. V5 is V3 with one rule replaced, so what the V3 section below says about the families, setup mode, recipients, the generation, the pause and the exits holds for V5; the V1, T6, V2, V3 and LeftClaw suites run on V5 (`test/MamoruActionPolicyV5Suites.t.sol`, `test/MamoruActionPolicyV5Families.t.sol`), with the M-5 tests rewritten for the rule V5 has in its place.

The rule replaced is LeftClaw's M-5: V3 refuses an enable (or the first priced use of a config enabled at setup) unless the pool's depth over the band covers the **whole daily budget** at that instant. In a pool with ~7.5k USDC of depth, a 15k daily budget therefore refused a 449 USDC swap (`test_ticket_449UsdcSwapRefusedByV3PassesOnV5`), and a pool thin for a moment refused the owner's approval.

## The bounds, read at every use

```
N       = max(bandTicks / 10, 1)                             ticks (volatile pools: 10 = 0.10 %; the stable pool: 1 = 0.01 %)
mean    = (W << 128) / (delta + W + 1)                       W = the short TWAP window (300 s); delta = growth of the pool's
                                                             secondsPerLiquidityCumulativeX128 over W; 0 when delta is 0
depth(n)= sum over the segments from the exact spot price to the price n ticks away of
          amount(segment, min(live liquidity of the segment, mean))      in the token sold, in the budget token

operation   used(account, pool, this block timestamp) + value  <=  depth(N)
flow        moved(account, pool, the last long TWAP window) + value  <=  depth(bandTicks)
budget      V3's: the bucket (perWindow) and the approval's total
```

A buy uses the depth of the direction it sells in; a mint or increase the smaller of the two. `used` and `moved` add up the value of every priced call V5 has accepted for the account in the pool, in any direction. `value` is V3's: what the operation charges to the budget, at the worst price of the accepted range, plus one unit when it was converted, so no sale is ever charged zero. `moved` is kept in seven parts of a sixth of the window: a call is never forgotten early and is remembered at most a sixth longer (5 minutes of 30). `opRoom(account, pool)` answers what one more call may be worth now under all of this, for each kind of call, and 0 whenever validation would refuse any size.

**An exit** (a swap into the budget token) is measured on the live liquidity, without the mean; it needs no ring, and the flow counts it but does not refuse it.

One block timestamp is not one block: Base makes five blocks a second and Monad about three (measured 29 Dec 2026), and they share it. An account has one bound for all of them.

| Attempt | What stops it |
|---|---|
| Liquidity added in the same block or transaction (JIT), in range or on the next ticks | Every segment is capped at the pool's mean over W. The pool writes its accumulator with the liquidity **before** a change, so liquidity counts for the seconds it has stood, and the mean is harmonic: any amount standing t of W seconds raises it by at most W / (W - t). The cap is the pool's in-range history, not that segment's: liquidity put for one block on an empty stretch beside the spot does count, up to the mean. |
| Liquidity removed just before | The live liquidity counts where it is under the mean. Removed **between** validation and execution: next section. |
| Spot pushed in the same block | Swap, mint and increase refuse a spot outside the TWAP range (V3's M-2). Inside it, the walk starts at the pushed price, still under the mean. |
| Splitting: many small calls in one batch, one userOp or several userOps of one timestamp | SmartSession validates every call of a batch before executing any, so the depth is the same for all of them: V5 sums them in storage. |
| Splitting over time: the largest operation at every timestamp, to walk the pool and the averages the range is made of | The flow: a band every long window, on the liquidity there is at validation. See "The promise is about validation" and "The walk". |
| A pool with no liquidity, or an accumulator that did not move | depth 0: every buy and mint is refused. |
| An oracle that can lose its history | Buys and mints need `slot0.observationCardinality` (what the ring holds) **over** the long window's seconds: the pool writes at most one observation a second, so 1,801 always reach back 1,800 s and 1,800 do not when one is written at this very second (`test_ringUnderAWriteEverySecond`). V3 read `observationCardinalityNext`, which anyone can raise without the pool having grown. Slots allocated and not yet written: `observe` refuses (`OLD`), and `opRoom` answers 0. Long windows over 65,534 s, which no ring can hold, are refused at enable. |
| Rounding | Down at every step of the depth, up in the value. A swap's minimum is at least 1. Fuzzed against the pool's own swap math (`testFuzz_*` in `test/MamoruActionPolicyV5.t.sol`); on live pools a swap of the full room moves the price under N ticks (`test/V5DepthFork.t.sol`). |
| Overflow | Amounts saturate at uint128 before a quote; ticks and prices are clamped to TickMath's limits; the accumulator's wrap at 2^160 is an unchecked subtraction, as in the pool. |

## The promise is about validation

V5 is a SmartSession policy: it reads the pool while the operation is validated and cannot look again when the swap runs (the call goes straight to the router). What holds at execution is the swap's own price limit and minimum, the farthest V5 lets through: the edge of the range. So N ticks is what one operation moves the price, and a band every long window what an account's buys move it, **when nothing else touches the pool in between**. Both are measured then, the flow as much as the operation, and these are the ways something can:

- **The account's own decrease, before the swap.** In the same operation, or in two of the same bundle: the EntryPoint validates every operation of a bundle before it runs any. Validation counts the liquidity the decrease then takes away. A key can use the order: with the account holding 99 % of a pool, a decrease, a collect and a sale of 9 % of the depth read before moved the price 89 ticks, inside the 100 of the range; sized over it, the whole operation reverts (`test_inOneOperationTheDepthIsTheOneBefore`, through the real EntryPoint). The engine never builds that batch under V5 (`assertDecreaseAlone`): it sends the swap in a later operation sized from `opRoom` read after the decrease (`test_inTwoOperationsTheBoundHolds`).
- **Somebody else's operation first in the bundle.** Liquidity up to the mean, flash-minted before validation and burned before the victim's swap runs, does the same. A key that is its own bundler can do it with liquidity that stands in the pool: out before its buy runs, back in after it, in every bundle. The mean and the flow have counted it, the buy goes to the edge of the range, and the flow stops nothing: next, "The walk".
- **Several accounts.** See below.

In all of them the loss per unit is that of the range, not of N ticks. The policy's own mint and increase run their checks again at execution (the spot inside the range); a swap has only its limit and its minimum.

## The worst day

What a stolen key can take in a pool, against a market that has not moved with it:

```
width  = 2 x bandTicks - 1 ticks at most                     the whole range: the market may stand at one edge and the fill at the other
spent  = min(total left, perWindow + perWindow x T / budgetWindow)       in T seconds: the bucket starts full and refills all along
loss  <= spent x (width + the pool's fee)
```

The bucket is not a daily ceiling: the first day lets through **up to two budgets**, each later one one, and the approval's `total` ends it. Every pool has its own. V3's bucket is the same; what V3 also had is that the budget could not be over the pool's depth.

An account with a 10,000 USDC cap on conservador-live-v10 (sizes and pools as of 29 Dec 2026):

| Pool | perWindow | total | First 24 h, at most | width + fee | Loss, at most |
|---|---|---|---|---|---|
| USDC/cbBTC 0.05 % | 5,000 | 25,000 | 10,000 | 1.99 % + 0.05 % | 204 USDC |
| WETH/USDC 0.3 % | 5,000 | 25,000 | 10,000 | 1.99 % + 0.30 % | 229 USDC |
| USDC/USDT 0.01 % | 25,000 | 50,000 | 50,000 | 0.19 % + 0.01 % | 100 USDC |
| Together | | | | | **533 USDC, 5.3 % of the cap** |

For the whole approval (the totals, up to a year): 510 + 573 + 100 = 1,183 USDC, 11.8 % of the cap. It is an upper bound: it takes a counterparty at the far edge for every unit, while the averages stand still at the other.

The Safe on Monad (`live-wmon-usdc-monad-v7`) has one pool, WMON/USDC 0.3 %, and a cap of its own: what may cross to it, at most the depth of the band over 1.5 when the approval is prepared (`fitRemote`). For a cap of 1,000 USDC there:

| Budget | perWindow | total | First 24 h, at most | width + fee | First day | Whole approval |
|---|---|---|---|---|---|---|
| 1.5 x the cap, refilled over 2 days | 1,500 | 10,000 | 2,250 | 1.99 % + 0.30 % | **52 USDC, 5.2 % of the cap** | **229 USDC, 22.9 %** |
| v6's, 3 x the cap over 1 day | 3,000 | 10,000 | 6,000 | the same | 137 USDC, 13.7 % | 229 USDC, 22.9 % |

The first day is what Base has. The whole approval is twice Base's, because the total is 10 times the cap and not 5: a key needs 11 days to spend it (2.3 with v6's budget), and an honest account needs it, as one entry of the whole cap and its exit charge 2.0 x the cap and each re-range about 1.5. What the smaller budget costs: right after an entry of the whole cap the bucket is empty, and selling the WMON of that position takes up to 16 hours of refill, in pieces. The decrease never waits.

**A failed execution spends the budget.** The charge is made at validation and nothing gives it back (T6 L-2, V3's). A key can empty the bucket, and with time the total, with swaps whose own minimum cannot be met, at the price of their gas; then exits wait for the refill, or for the owner once the total is gone. It takes nothing, and a key that wants to do it with real swaps already can.

## The walk

The range follows the pool's own averages, so a key that trades in one direction for long enough moves the range with it. The averages are the pool's: **V5 has no reference outside the pool it trades in**, and neither had V3 (the stable pool has its anchor). A pool that someone holds at a false price for the long window, with liquidity of their own, is a false price V5 believes; what it costs them is the arbitrage of everybody else for half an hour. What ends the loss then is the budget and the total, in full, not a percentage of them. Only pools with a deep market belong in the list.

Measured on a real pool with nobody else trading and a budget that stops nothing, with the most V5 takes sent at every timestamp for an hour (`test_walkForAnHour_*`):

- **Buys: 201 ticks in the hour.** The flow holds them to a band each long window. Without it the same session moves about four bands an hour (0.11 ticks a second).
- **Buys with the pool's liquidity out while they run: 463 ticks in the hour** (`test_walkForAnHour_liquidityOutBetweenValidationAndExecution`, through the real EntryPoint). A stranger to the account holds 99 % of the pool; each bundle takes it out after validation, runs the buy and puts it back: 99 ticks in the first bundle, 193 in 20 minutes, 330 in 40. The flow refused none of the 666 buys: they sold 478 tokens, where it allows 10,244 every half hour. So here the distance is not what the budget pays for, and the rest of the budget can then be spent at the price reached. What it takes: capital standing in the pool for the long window, and between bundles that capital is back in at the wrong price, for any arbitrage to take. Here nobody else trades.
- **Exits: 459 ticks in the hour.** The flow does not stop an exit; the pace is that of the averages and the distance is what the budget pays for: about `bandTicks x spent / depth(bandTicks)`.
- **Exits with a budget V3 would accept** (perWindow at most the depth over the band): 102 ticks.

With real budgets the distance is small where the pool is deep: 10,000 USDC in USDC/cbBTC (107,000 USDC over the band, median of 28 days) is a tenth of a band. In WMON/USDC (4,115 USDC over the band at the median, 1,561 at the 1st percentile) a 1,000 USDC cap lets through 2,250 USDC on the first day: half a band at the median. The cap being at most the depth over 1.5, it is a band and a half at most at the depth the approval was prepared on, which adds up to 1.7 % of the cap to the first day.

## Several accounts

Every bound here is **per account and pool**. The operator makes one session key for each account, and keeps them all in one store: whoever takes the store, or the host, has every account at once. Fifteen accounts validated on the same state and executed one after the other moved a pool 90 ticks, not ten: nine filled, and the six with nothing left before the edge of the range reverted (`test_manyAccountsInOneBundle`). So K accounts move a pool up to K x N ticks at one timestamp, at most to the edge of the range, and K flows walk it K times as far, at most at the pace of the averages (about four bands an hour). No attacker capital is needed. A bound per pool over all accounts was not added: any account could then use it up for the others.

## What V5 gives up against V3

- **The daily budget is no longer at most the pool's depth.** The flow gives it back as a rate for buys and mints: at most the depth over the band every long window, where V3 allowed that much a day. For exits there is no such rate. V3 held them too, through the budget; with a budget over the depth, V5 lets a key sell out of the other token farther than V3 could.
- **Exits read liquidity that may have been added for them.** Without the mean, liquidity put in the same block counts for a swap into the budget token. It can make one exit larger, never worse priced than the minimum and the limit.
- **An enable outside setup no longer reads the depth.** It still asks that the pool's ring was raised (`observationCardinalityNext` over the long window); what the ring holds is read at every priced use but an exit.
- **Two deployments keep two budgets.** V3 and V5 count apart, and so do their pauses and generations. An account that moves from one to the other gets a full bucket the same day; one that kept a V3 session enabled beside V5's would have both budgets for good. So the approval that moves an account removes its earlier sessions in the same transaction, and the operator refuses to prepare it when SmartSession's own list for the Safe (`getPermissionIDs`) has one that it does not remove, known to it or not (`assertOldPolicyLeaves`).

## Exits: what still refuses one

A decrease, a collect and a burn read neither the depth, nor the ring, nor the budget. A swap back into the budget token reads the live liquidity only, so a pool gone thin, or pushed through an empty stretch for a second, no longer holds an account in the other token: `test_wayOutOfAThinPool` takes a whole position out of a pool nearly empty for a moment, decrease, collect and slices of ten ticks. What can still refuse it:

| What | Which calls | Until |
|---|---|---|
| The two averages about two bands apart (a fast move, or a push held for some time) | decrease and swap | they meet again: at most the long window after the price rests |
| The spot outside the range | swap | it comes back, or the averages reach it |
| The stable pool off its anchor (0.40 %) | swap; not the decrease (M-6) | the peg returns |
| No live liquidity on the way | swap | somebody adds some |
| The bucket empty, or the total spent | swap | the refill; a renewal for the total |
| A guardian's pause, a generation retired | all | the guardian or the owner |
| No history for the long window in the pool | decrease and swap | it has it; a ring this size does not lose it |

None of this is in the owner's way: a transaction signed with the owner's passkey does not go through the session or this policy. The owner can take the liquidity out, swap in any venue or withdraw at any time.

## What V5 refuses that V3 did not

- A single buy, mint or increase over the depth of N ticks, however large the budget left. The engine cuts it and sends the rest later. Mints are held to the same number although a mint in range does not move the price. How often it happens: next section.
- Several priced calls of one timestamp whose sum is over it.
- Buys and mints that add up, in half an hour, to more than the depth over the band.
- Buys and mints for up to W after the pool's in-range liquidity was near zero, because a harmonic mean remembers it. An outsider can cause it for a fee: push the price across all the liquidity into an empty range, hold it there for a second, and come back. V3 stops on the same push, by its short TWAP and spot check.
- Buys and mints on a pool whose ring holds 1,800 observations or fewer (long window 1,800 s).

## How often it would refuse an honest operation

The bounds computed at 4,032 blocks of each Base pool and 4,030 of the Monad one, one every ten minutes over the 28 days to 29 Dec 2026, with the contract's own code on the chain's state. Leaving out the moments when the price range refuses everything, in V3 too (range empty or spot outside it: 2.2 % of the samples in USDC/cbBTC, 2.0 % in WETH/USDC, 8.9 % in WMON/USDC, 0.8 % in USDC/USDT). Also left out, because it is over: WMON/USDC held 1,800 observations until block 131,268,441 (about 16 Dec), 53 % of its samples, and V5 would have refused every buy and mint there until then. All four pools hold 2,000 now.

| Pool | Depth of N ticks, USDC: 1st percentile / median | A buy refused in one piece at N | at 2N | at 3N |
|---|---|---|---|---|
| WETH/USDC | 121,434 / 255,340 | 50,000: 0 % | 0 % | 0 % |
| USDC/cbBTC | 4,307 / 10,942 | 2,500: 0 %; 5,000: 1.6 %; 10,000: 33.4 % | 10,000: 1.6 % | 10,000: 0.3 % |
| USDC/USDT | 2,935 / 14,393 | 449: 0.3 %; 1,000: 0.6 %; 5,000: 3.1 %; 10,000: 22.6 % | 5,000: 0.8 %; 10,000: 4.2 % | 5,000: 0.6 %; 10,000: 2.1 % |
| WMON/USDC (Monad) | 150 / 410 | 100: 0.2 %; 250: 11.9 %; 449: 55.6 %; 1,000: 99.9 % | 449: 9.0 %; 1,000: 67.4 % | 449: 0.9 %; 1,000: 31.3 % |

What the engine really sent on Base in those 28 days, each operation against the bounds at the block before it, those of the same timestamp and of the last half hour added up: 947 buys, sales and mints, none refused; the largest took 20.6 % of its bound and 2.7 % of the flow. That says little about larger accounts: the median operation was 0.43 USDC, 77 were of 100 USDC or more, 9 of 449 or more, none of 1,000, and none was in USDC/USDT. The table is what to read for those. On Monad those accounts sent nothing in the 28 days: there is no real operation to compare with.

"In one piece" is not lost: the engine cuts the operation to the room. At those depths, with its 20 % margin, 449 USDC into WMON/USDC goes in 2 operations at the median, 4 at the 95th percentile and 7 at worst; 1,000 USDC in 4, 7 and 16; 10,000 USDC into USDC/cbBTC in 2, 3 and 5.

## Validation gas

`_priced` reads `slot0`, `liquidity`, `tickSpacing`, `observe` and the ticks inside the band. Measured on a Base fork with real userOps (`test/V5SetupFork.t.sol`): `swapBounds` plus `checkAction` of a swap 374k to 418k gas; a whole `handleOps` 690k (swap) and 1.27M (mint), under MamoruGasPolicy's 3M `verificationGasLimit`. Two calls in the same batch pay it twice.

On Monad, with its own gas prices and the live pool (block 134,990,000, `V5UserOpGasMonad`), the least `verificationGasLimit` an operation validates with is 638k for a swap (approve, swap) and 698k for a mint (approve, approve, mint), against the 3M of `MONAD_GAS_CAPS`. The first read of the pool costs 18,830 gas there.

## Deployment

`script/DeployV5.s.sol`: the init code hash, the address and what the init code does not hold (pools, resolver, vault assets, the ring's target) are pinned per chain (`test/DeployV5.t.sol`). Runbook: `specs/007-onchain-action-policy/results/v5-deploy-runbook.md`. `MamoruPauseGate` on Base is bound to V3: no approval is built on V5 with a gate bound to another policy (`v4DeploymentOf`), so a V5 policy with a `bridge-out` grant needs its own gate first (conservador-live-v10 has no such grant).

# MamoruActionPolicyV4: threat model (spec 010 one authorization, amendment A1)

Scope: `src/MamoruActionPolicyV4.sol` (with `MamoruV4Helper`, created by V4), `src/MamoruGasPolicyV2.sol`, `src/MamoruV4Table.sol` (`MamoruV4Chains`, `MamoruV4Classes`), `src/MamoruRemoteSafe.sol` (`MamoruRemoteInit` and the initializer encoders), `src/MamoruMigrationCheck.sol`, `src/MamoruV4Lens.sol` (views only) (otto/mamoru#292, #316, #317). Not deployed and not audited. Results: `specs/010-one-authorization/results/t2-t4-contracts-2026-11-02.md` (r2) and `specs/010-one-authorization/results/t1c-a1-probe-2026-11-02.md` (A1).

The account carries **one** SmartSession session per chain: a fallback action (`FALLBACK_TARGET_FLAG`) whose only action policy is V4, and `MamoruGasPolicyV2` as its only userOp policy. A home account's session has one more action, `(V4, registerRemote)` (otto/mamoru#356, R7): V4 with the same Init, and UniActionPolicy pinning the domain and the remote session key the owner signs (or refusing every call when the account has no remote). V4 derives the remote from the key `registerRemote` is given, so with the fallback alone a leaked session key could register a remote whose session is its own and bridge the balance there; SmartSession checks a call against its own (target, selector) action and never falls back for it. The owner signs once (`InitV4`: the cap C, the generation, and for a remote Safe its home). **Nobody holds a key over V4 after deployment** (A1, spec 009 C2-C6): no guardian, no registry, no admin, no owner, no upgrade, no pause. Which pools are eligible follows from rules checked at every use; vaults and chains are exact tables in code (`MamoruV4Table`); everything that could send value elsewhere (router, position manager, messenger, transmitter, tokens, Safe stack, the remote's shape) is a constant. A new token, vault, class or chain is a new table, so a new V4 version the owner adopts with one opt-in signature (`ADD-A-CHAIN.md`).

Adversaries: a leaked **session key** (or a misbehaving operator); an outsider with capital (pools, prices); Circle (CCTP). Not covered: anything the owner signs (withdrawals, Stop, rotations, migrations, adopting a version), Circle's issuer powers over USDC, Uniswap, Safe, Rhinestone's code as deployed, and a listed vault curator's conduct inside the vault's share of C.

## I1: funds land only in the owner's Safes; approvals only to V4

| Check | Threat | Why it holds |
|---|---|---|
| `checkAction` admits only: V4's own functions (`swap`, `mint`, `increase`, `deposit`, `redeem`, `bridge`, `registerRemote`, `clock`, `checkExit`, `assertZero`, `announceReady`); `approve(V4, x)` on any target but the position manager; the position manager's `decreaseLiquidity`, `collect` (recipient the account), `burn` of admitted positions; `receiveMessage` on the pinned CCTP transmitter; wrap / unwrap of the native coin. Everything else is FAILED. | A key approves the router, a vault, the messenger or itself, calls them directly, transfers, withdraws the EntryPoint deposit, calls the Safe itself (installModule, setRegistry, owner changes). | The fallback action sends every call of every session op through `checkAction` (T1). Tested at validation through the real stack (`V4UserOpFork.test_validationRefusals`: a call to the Safe, `installModule`, a direct router swap, a transfer, approvals to others) and directly (`test_I1_checkActionAdmitsOnlyV4AndExits`). |
| Each V4 spending function pulls the exact amount from `msg.sender`, approves the pinned counterparty for exactly that amount, acts with the account as recipient, resets the allowance to 0 and returns any rest. | The counterparty pulls more, or an allowance lingers on the router / manager / vault / messenger. | Tests assert allowances back to 0 and nothing left in V4 after every action. |
| Every non-zero `approve` in a session batch is followed by its reset and `assertZero(token)` (MamoruGasPolicyV2, spec 009 POL-07). | An allowance to V4 outlives the batch. | Even then it is inert: V4 only pulls from `msg.sender`, inside its own checked functions (`test_I1_leftoverAllowanceIsInert`). |
| Every check of V3's swap / mint / increase / vault / bridge paths, and an exit's price check (`checkExit`), runs at **execution**, with the account as `msg.sender`. | A check at validation and an action at execution see different states (V3's LeftClaw M-2 window). | No window; a failing check reverts the action (nothing charged, nothing moved; the op's gas still advances the gas rate). |
| Native value only in `deposit()` on the chain's pinned wrapped native, `withdraw(uint256)` there with value 0 (#307). | Native value leaves. | WETH9 credits and pays back `msg.sender`, the account (`test_checkAction_nativeValueOnlyToWrap`, `test_sibling_valueElsewhereRefused`). |
| The session cannot sign for the account. | A leaked key signs a `permit` / Permit2 order. | The V4 session has no ERC-1271 policy; SmartSession refuses (`test_sessionKeyCannotSignForTheAccount`). |

## Eligibility by rule, and the tables (A1; replaces MamoruRegistry)

| Check | Threat | Why it holds |
|---|---|---|
| A pool is eligible for an entry when (1) it is `factory.getPool(t0, t1, fee)` of the chain's pinned factory, (2) both tokens are pinned, one a pinned stable, and the pair has a class, (3) its fee is in the class's fee set, (4) its observation ring holds at least the class's long window (T6 L-4, kept; #345 P2-2: slot0's filled `observationCardinality`, not `observationCardinalityNext`, which one call raises before any slot is written), and `observe` serves it, (5) its in-band depth covers 20 x the call (I2), (6) a stable pair's price is within the parity anchor, (7) its long TWAP and its spot are within the class's band of the pair's pinned reference pool. (`MamoruV4Helper.priced`.) | An outsider creates a pool of pinned tokens on a new fee tier or a thin chain, holds its price, supplies the depth. | Rule 7 binds such a pool to one band of the market the reference pool shows; the per-asset sub-bucket caps all pools of an asset together (a second pool adds no room). Tests: `test_A1_rule2_*`, `test_A1_rule3_feeSet`, `test_A1_rule7_referencePoolAndSharedSubBucket`, `test_trapPoolRefused`. |
| Class parameters (windows, band, anchor, ratio, fee set) are rows of `MamoruV4Classes`, checked against V3's hard bounds by `test/MamoruV4Classes.t.sol`. | A wrong parameter. | Nobody can change one after deployment; a mistake stays until a new version, so the unit test and the fork deploy test (`DeployV4Fork`: every reference pool eligible on its chain) are the gate before T7. |
| Vaults: the exact addresses of the chain's table, each with a pinned stable as `asset()` and a ratio <= `MAX_VAULT_RATIO_BPS` (`MamoruV4Helper.vaultEntry`, the one place the vault model lives). | Anyone can create a MetaMorpho vault with a hostile curator; without an admin nobody vets it. | Only listed vaults (`test_A1_hostileCuratorVaultNotListed`, `test_hostileVaultRefused`). |
| **Exits are never gated by eligibility**: decrease, collect, burn of an admitted position and redeem from a listed vault work whatever the pool's eligibility is now; `checkExit` prices the decrease with the pair's class only. **A fast move** (#345 P2-1): the exit range (`MamoruV4Helper.exitRange`) is always the hull of the bands around the long and short TWAP, [min - band + 1, max + band]. V3's intersection left out the spot once the TWAPs were more than band apart (empty past 2 x band), so a crash refused exits for up to the long window. Residual: in the first minutes of a move (at most the 5 min short window), a spot more than one band past both TWAPs is still refused. | A pool that stops being eligible (thin, depegged, delisted by the factory) locks positions; a fast move locks them for 30 min; a sandwich uses the wider range. | `test_A1_ineligiblePoolIsExitOnly`, `test_M6_depegDoesNotLockTheExit`, `test_345_fastCrashDoesNotBlockTheExit`, `test_345_exitPassesThroughoutACrash` (steps of 230 and 450 ticks, sampled from 5 to 30 min). The hull never accepts a spot more than one band past both TWAPs, and a one-block push moves its edges by a few ticks only: `test_345_manipulatedSpotCannotExtractBeyondTheBand`, `test_345_crashThenPushPastTheHullRefused`. Entries keep the intersection and the anchor. |
| Chains: a row of `MamoruV4Chains` per chain id (factory, position manager, router, stables, assets, wrapped native, CCTP domain, gas rate). A chain outside the table refuses every enable and every validation. CCTP domain 0 is Ethereum, never a sentinel. | A route to an unverified chain. | `test_unsupportedChainFailsClosed`, `test_A1_nothingOutsideTheTables` (Arbitrum's domain refused). |
| Safe stack and CCTP code hashes at every enable (singleton, factory, MultiSend, Safe7579, launchpad, shared signer, SmartSession, OwnableValidator, TokenMessengerV2, MessageTransmitterV2). | A chain where the canonical address runs different code. | `BadStack` (tested by etching one). |
| `MamoruV4Table`, the gas policy, V4, its helper and `MamoruRemoteInit` are CREATE2 with chain-independent init code. | "The same address" means different code on another chain. | `DeployV4Fork.test_sameAddressesEverywhere`, `V4RemoteFork` setUp. |

## I2: price and depth

V3's two-TWAP range, anchor, swap bounds, mint/increase minimums at the spot, decrease minimums without the anchor (M-6), on the hull of the two TWAP bands (#345 P2-1, see the exits row above): in `MamoruV4Helper`, run at execution, with the class's parameters. At every priced use the in-band depth must cover `DEPTH_MULTIPLE` (20) times the call's value (LeftClaw M-5; the walk is capped at 64 steps per direction, which can only refuse more).

## I3: positions

As V3: only positions minted through V4 or admitted in an owner-signed Init. The account-wide Init revokes a position for good (M-4). Validation of decrease / collect / burn is static (an admitted position, from the account's own storage); ownership is checked by `checkExit` and by the position manager itself at execution.

## I4: the remote Safe and readiness (A1: by CCTP, not by a key)

| Check | Threat | Why it holds |
|---|---|---|
| `remoteOf` is computed by V4 from the account's **current** owners, threshold and passkey, the domain, the session key and V4's canonical initializer; `registerRemote` acts on `msg.sender` only. | A key names another account's state; a revoked key is carried into a new remote (r2 P0). | `test_I4_registerRemoteWithAnotherAccountsStateRefused`. |
| The initializer reads only code and immutable state (Safe7579 with the ERC-7484 registry off, SmartSession in UNSAFE_ENABLE). | The remote cannot be deployed after funds were minted to it (r2 P0-1). | `test_I4_remoteEndToEnd` (minted first, deployed after), `test_I4_remoteDeploysAnyDay`. |
| **Readiness.** On the remote's chain anyone calls `announceReady(safe, homeDomain, sessionKey)`: V4 there reads the Safe back (SafeProxy 1.4.1 code hash, the pinned singleton, Safe7579 enabled, SmartSession installed) and requires the named V4 session to be enabled in SmartSession and bound to this V4 at the current generation (a stopped Safe cannot be announced) and requires that `safe` is the canonical remote of its home recomputed from its own owners and `sessionKey`, then sends `(home, safe, ownersHash)` through the pinned MessageTransmitterV2 to the same V4 on the home domain (finality 2000, open destination caller). The home's V4 accepts it in `handleReceiveFinalizedMessage` only from the pinned transmitter, from `address(this)`, from a table domain other than its own, at finality >= 2000, and writes readiness only for the registered remote with the same owners hash, which must also be the account's current one. Unfinalized messages always revert. A home Safe announces to its sibling the same way (`home == safe`). | A burn to an address nobody verified (r4 P0); a burn during a rotation (r3 P0-1); a look-alike Safe with the victim's owners announcing; a forged message. | No key: the read-back the guardian used to do off chain is done by code, and the only trust added is CCTP, which already moves the funds. A forged message (only Circle could forge one) passes only for the address V4 itself computed, the user's own Safe, deployable by anyone. Any owner change clears readiness. Tests: `test_A1_stoppedSafeCannotBeAnnounced`, `test_I4_remoteEndToEnd` (a real CCTP V2 message Monad -> Base through `receiveMessage`, relayed by the account's own session), `V4EthereumSiblingFork` (Base -> Ethereum), `test_A1_readinessMessageChecks`, `test_A1_announceReadyRefusals`, `test_I4_ownerChangeClearsReadiness`. |
| A remote Safe bridges only to its `home`, on its `homeDomain`, with no readiness check. | A remote's funds go anywhere else. | The home exists by construction (it registered the remote through its own V4 session). |
| Every burn is CCTP V2 Standard (finality 2000) with a `maxFee` the caller names, at most the chain's pinned `cctpFeeCapBps` of the amount (10 bps on Base, Monad and Ethereum; the table's value <= `MAX_CCTP_FEE_CAP_BPS` = 100, checked by `DeployV4.checkTable` and `test_cctpFeeCap`). A non-zero `maxFee` is charged in full to the account bucket, the 24 h and the 30-day caps (sub-bucket key: the messenger, at 100 % of C); `maxFee = 0` charges nothing (#345 P2-5). | V3 pinned `maxFee = 0`: a fee added by Circle to Standard transfers reverts every burn, bridge-back included, until a new V4. A leaked key burns value to Circle hop after hop. | The fee goes to Circle's fee recipient, never to the controller. Its rate is bounded per burn by the cap and in total by C per 24 h. No absolute ceiling: the bps cap scales with the amount and a flat ceiling would refuse large bridges again. Residual: with a non-zero fee, a bridge-back waits for bucket room for the fee (at most 10 bps of the amount). `test_345_bridgeMaxFeeCappedAndCharged`. |

**The pinned remote (otto/mamoru#356, R7).** A home session registers only the remote the owner signed: `(V4, registerRemote)` with UniActionPolicy EQUAL on the domain and on the remote session key (`V4RegisterRemoteFork`; setup mode end to end: `a1-e2e-fork.test.ts` step 3b). Who picks that key, and who checks it:
- *A leaked session key* (closed): it cannot register a remote of its own; the pin is in the signed session. An account still running a session from before the pin is never run by the operator: it winds down (inactive, `ONE_AUTH_LEGACY_SESSION`), its grant waits for the owner's Stop, and Stop and the return home stay open.
- *A misbehaving Base operator, migration and Start* (closed by the Worker): the operator proposes the pin, and before the owner is asked to sign, the Worker asks the Monad operator itself for this account's remote key (`POST remote-key`) and refuses any other key or domain (`BUILD_MISMATCH`; Monad unreachable: `REMOTE_PIN_UNAVAILABLE`, nothing signed). A null pin (no remote) needs no check: the session then registers nothing. A prepare without the builder's input is refused for a migration, and for an activation of an account in the one-authorization scope by the Worker's own flags (unreadable flags: refused). `remote-pin-worker.test.ts` runs the check against the operator's own server.
- *A misbehaving Base operator, Start of an account outside the one-authorization scope* (open, pre-existing): an activation without the builder's input (the v1-v6 Start) is still passed on, and the client signs the operator's `safeTxHash` as given (it neither decodes nor rebuilds an activation). Such a Start could carry a V4 home session with a pin of the operator's choosing, or none, without the Worker's check: the same blind signing of an operator hash that every v1-v6 Start already has. Closed when otto/mamoru#333 retires v1-v6 and the Worker refuses every activation without input.
- *A misbehaving Base operator, sign-up on V4 (setup mode)* (open, not reachable yet): the pin comes in the operator's `one-auth-key` answer and the Safe's address commits to it. The Worker has no setup-mode path today (no D1 field; `accountContext` never carries `oneAuth`), so no sign-up reaches it; when that path is built, the Worker must check the pin against the Monad operator the same way before the client builds the Safe.
- *Base and Monad operators both compromised*: out of scope; they hold the session keys on both chains.

Residual (accepted in the spec): a compromised (not lost) passkey controls every remote until rotated there; a leaked session key of a pinned home can re-register only the pinned key, and can keep re-registering it to clear readiness (griefing, no loss); Circle can withhold attestations (bridging and readiness stop, funds at rest do not).

## I5: the account's budget per chain

| Limit | Mechanism | Crossing call |
|---|---|---|
| Account bucket | Token bucket of capacity C, refilled C per day. | Reverts `BudgetExceeded(0)`. |
| Per asset / per stable class / per vault | Token bucket of `ratioBps x C` (the class's or the vault's ratio), same refill; a capacity change settles the refill at the old rate first (LeftClaw M-3). One sub-bucket per volatile asset shared by all its pools and fee tiers. | Reverts `BudgetExceeded(key)`. |
| Rolling 30 days | Sum over 31 daily periods <= 3C. | Reverts `Cap30Exceeded`. |
| Rolling 24 h | Sum over 25 hourly periods <= C. | Reverts `Cap24hExceeded`. Nothing pauses (A1). |

No lifetime total and no review threshold (spec 010 Decision, A1): the conservative bound is the whole permitted spend, C per 24 h and 3C per 30 days per chain, with no end in time until the owner stops the session on every chain (`test_A1_noLifetimeTotal`). Vault exposure is capped at the position: the account's current holding in a vault (its own accounting, rounded against the depositor) plus a deposit stays within `ratioBps x C` (`test_listedVaultExposureCapped`).

## I6: gas (`MamoruGasPolicyV2`), A1

Per-op caps on every gas field and the max fee, then a clock-free GCRA rate per account: each op costs its prefund `(call + verification + preVerification + paymaster limits) x maxFeePerGas`, charged at validation against the claimed time T of the batch's leading `clock(T)`; the policy returns `validAfter = T - S`, `validUntil = T + S` (S = 5 minutes), which SmartSession intersects and the EntryPoint enforces (`test_claimedTimeOutsideSlackRefused`: AA22 outside S). At most G per W plus a burst of G (Base 0.002 ETH a day, Monad 5 MON, Ethereum 0.01 ETH), reverting ops included, no reviewer, nothing to reset (`test_gasGriefingHitsTheRate`: 3 ops a day at the caps, 31 days at most G each, then the next window serves again). The batch shape (batch mode, default exec type, leading clock, no action-free op, `checkExit` before each decrease, approve reset + `assertZero`) is checked statelessly on the whole `userOp.callData`.

## I7, I8: no guardian, nothing to add or remove

V4, the gas policy and the table have no guardian, no pause state, no `review`, `setReady`, `cancel`, no owner and no setter (`DeployMamoruV4.forbiddenSelectors`, refused by the deploy script's `check` and by `test_deploymentShapeAndSizes`). Every constructor argument is an address of the same stack (gas policy, table), identical on every chain.

## Deployment (T7)

`script/DeployV4.s.sol` deploys the stack at the addresses `predict()` gives and pins them (`EXPECTED_*`); `run()` checks the wiring inside forge's simulation and `DeployV4Fork` on forks. Neither proves what a chain holds once the transactions landed. **After every broadcast, on each chain, `forge script script/DeployV4.s.sol --sig "verify()" --rpc-url <chain>` runs `check(predict())` against that chain's live RPC** (#345 P2-3): pinned addresses, code, wiring, no forbidden selector, the table's rows and reference pools, the ModuleRecords. Nothing is announced or offered for adoption on a chain until it passes there.

## Threat model, worst case per chain (C = the owner's cap)

| Who | Bound | Measured |
|---|---|---|
| Leaked session key | Trades at a bad price within the bands: the whole permitted spend, C per 24 h, 3C per 30 days per chain, with no end in time until the owner stops it; one listed vault holds at most `ratioBps x C <= C/2`. Funds only reach the user's own Safes. | Single-block sandwich on WETH/USDC 0.3 % at its class: 18 bps of C on the day, stopped by WETH's 15 % sub-bucket (`test_worstCaseDailyLossAtTheClass`). |
| Leaked session key, gas | G per W plus a burst of G per chain. | Above. |
| Outsider with capital | A pool of pinned tokens is usable only within one band of the reference pool, under the asset's sub-bucket. | `test_A1_rule7_*`. |
| Circle (CCTP) | Withholding stops bridges and readiness, never funds at rest. A forged readiness only names V4's own computed address. | |
| Compromised operator | Within I1-I6; withdrawal stays owner-only; refusal stops Mamoru's offer, not the user. | |
| The Mamoru team after deploy | Nothing on V4. | |

## Migration (v2-v6 -> V4)

One owner Safe transaction: `removeSession` for every old id; `revokeEnableSignature` for every old id; self-attest V4 and the gas policy; enable the V4 session (positions admitted in its Init); then `MamoruMigrationCheck.assertMigrated(account, [v4 id], oldIds, noncesBefore)`. The check reverts unless:
- the V4 session is the only one enabled, read from SmartSession's own `getPermissionIDs` (`assertOnly`);
- every old id's ENABLE nonce (`getNonce`) moved past the value the operator read when building the transaction.

On a revert the Safe reverts the whole transaction (GS013).

Why the revocation (review r1 of #200, P1): `removeSession` does not touch `$signerNonce[id][account]`, over which SmartSession verifies an owner-signed ENABLE payload. An unused payload from a v2-v6 renewal would otherwise re-enable the old session after the migration, outside V4. The fork test shows exactly that on the first version of the migration (`test_enableReplayReEnablesAnOldSessionWithoutRevocation`), and shows it refused after the fix (`test_enableReplayRefusedAfterMigration`). `assertNone(account, ids)` remains as the spec's narrower check.

**Rule (review r2 of #200, P1): Mamoru never asks the passkey to sign a SmartSession ENABLE payload.** Owner signatures are Safe transaction hashes only (`enableSessions` inside `execTransaction`; a remote's session is committed in its Safe setup), and an ENABLE digest is a different EIP-712 hash, so no other owner signature can stand in for one. The set of signed-but-unused ENABLE payloads is therefore empty, and an old id the migration's list misses carries none. `packages/account/sessions/no-enable-mode.test.ts` fails if any production file under `apps/` or `packages/` (test code and `packages/scenarios` exempt) builds the ENABLE mode or an enable digest. Any future multichain-enable design (#230) must revoke by nonce and get its own security review before that guard is relaxed. Residual covered on chain: an old id that is still *enabled* but missing from the list is caught by `assertMigrated`'s "the V4 session is the only one enabled". Measured: 1.73M gas for a v6-shaped account (9 + 9 + 3 actions).

## ERC-7562 (A1, spec 009 POL-12)

V4's `checkAction` reads only the account's own storage (every mapping has the account as its last key, `_admitted[tokenId][account]` included). Its one external call is `TABLE.chain(block.chainid)` (#345 P2-4): a `pure` function of `MamoruV4Table`, a contract with no storage, so the call reads only code, the same for every account, and touches no storage slot. ERC-7562 bounds storage access and opcodes, not calls into a contract that has code (OP-041 bans calls to an address without code), so the call is allowed; the gas policy writes only `tatOf[account]` and reads no clock. `test/V4Erc7562Fork.t.sol` records every opcode of the account's `validateUserOp` (Safe, Safe7579, SmartSession, both policies, the table) for a swap, an exit, a bridge and a readiness-relay batch and applies OP-011, OP-012, OP-061 and STO-010/021: no violation in any frame. What a live bundler adds (OP-041, reputation) is in the T1c results.

# MamoruActionPolicyV3: threat model of each check

Scope: `src/MamoruActionPolicyV3.sol` (otto/mamoru#116 T1), with `MamoruV3Routes`, the vault and bridge checks V3 calls. Not deployed and not audited.

The adversary is someone holding a **session key**: a leaked operator key, or the operator itself if it misbehaves. The key signs userOps for the account. SmartSession lets an action through only when its (target, selector) is in the grant and every action policy on it returns success. V3 is meant to be the **only** action policy on every action of a Mamoru grant. Grants then need no UniActionPolicy param rules, and in particular no `ACCOUNT` refs, whose value is circular at setup time. That lets them be enabled inside the Safe setup (SmartSession `UNSAFE_ENABLE`, design D).

What V3 protects: **no session action moves value to anyone but the account**. The secondary goal is to keep the Uniswap paths inside V2's price and budget envelope. What it does not protect: anything the owner signs (Stop, withdrawals, renewals), and gas spend, which MamoruGasPolicy and TimeFramePolicy cover as userOp policies.

"account" below means the `account` argument SmartSession passes, which is the smart account being validated (the Safe). A session key cannot choose it.

## Common to every family

| Check | Threat | Why it holds |
|---|---|---|
| `msg.sender == SMART_SESSION` on `initializeWithMultiplexer` | Anyone writes an account's generation or bindings. | Only SmartSession calls this, from an owner-executed enable, an owner-signed ENABLE-mode op, or the Safe's own setup (UNSAFE_ENABLE in `onInstall`, which runs in the account's setup). A session key reaches none of these. |
| `msg.sender == SMART_SESSION` on `checkAction`, else FAILED | Someone spends an account's budget (it is charged at validation) through a direct call. | Only SmartSession validates. |
| Binding per (ConfigId, account), and a revert when absent | A grant enabled for one account is used for another. | SmartSession derives the ConfigId per permission and account. |
| `b.generation == generationOf[account]` | A key from an older approval keeps acting after a renewal. | Any owner-signed Init with generation + 1 retires every older binding of the account, in every family. |
| `isPaused(account)` | A leaked key keeps acting while the incident is handled. | The revoke-only guardian stops all three families. It cannot enable, widen or move anything. |
| `value == 0` | Native ETH leaves with a call. | No family needs value. |
| Init family by first word (`0x20` = V2's Uniswap `Init`; `1` = vaults; `2` = bridge; `3` = Uniswap at setup) | A Uniswap Init is read as a family Init, or the other way round. | `abi.encode` of V2's Init, a struct with a dynamic member, always starts with the offset 0x20, and family tags are 1, 2 and 3. Any other first word reverts (`BadInit(12)`), so a grant never binds by accident. |
| Setup mode (`abi.encode(3, Init)`): the enable reads no live market state | A frozen setup initializer becomes undeployable on a chain where bridged funds already wait at its address (review P1 of #158). | Outside setup, a Uniswap enable reads the pool's observation ring (T6 L-4) and its in-band depth (LeftClaw M-5), both of which the market can change. In setup mode those reads move to the config's first swap, mint or increase (`_liveChecks`); until they pass, those actions are refused and nothing else changes (decrease and collect of admitted positions never wait). `admit` must be empty (`BadInit(13)`), because admission reads the position manager. What the enable still reads is the pool's identity (token0, token1, fee, the factory's mapping), which is immutable once the pool exists. The mode is bound: it is accepted only for the account's first config of that pool (and that generation's siblings), so every renewal runs the live checks at enable (`BadInit(14)`); and it is part of the config hash, so one generation cannot mix modes, in either order (`ConfigMismatch`, raised before any live read, so a mixed list fails the same way on any day). It cannot be spoofed into a weakening: only SmartSession reaches the init, with owner-authorized data, and the mode moves the two checks, it never removes them. Residual: the session key chooses when the deferred M-5 runs, so a just-in-time in-band liquidity add can pass it once per account and pool; outside setup the operator already chooses when the enable lands, so this widens little. |

## Uniswap v3 (V2 unchanged)

Every check, comment and audit fix of V2 holds as it is (`MamoruActionPolicyV2.sol`, T6 and LeftClaw). V2 already checked recipients against `account` in-policy: the swap `recipient`, the policy's `mint` `recipient` (and `msg.sender` at execution), and `collect.recipient`. The UniActionPolicy `ACCOUNT` rules were therefore a second copy, and V3 grants drop them. The two live checks of an enable (observation ring, M-5 depth) run at enable time, outside setup, or at the first priced use of a config enabled in setup mode (see the common table); decrease, collect and burn never wait on them. Positions are managed through the admitted set (minted through the policy's `mint`, or named in owner-signed `Init.admit`), checked against `ownerOf(tokenId) == account`. `manage-any` therefore needs no per-position grant: the T0 `manage` grant pinned a tokenId and could never be granted at setup. Budgets (a token bucket plus a total per account and pool) and price ranges are V2's, with no change.

## ERC-4626 vaults (`FAMILY_VAULTS`)

| Check | Threat | Why it holds |
|---|---|---|
| Vault allowlist `vaultAsset[target] != 0`, constructor only | A key deposits into an attacker's vault (an ERC-4626 that takes the assets and returns worthless shares). | The list is fixed at deployment. There is no owner, setter or registry, so a compromised admin key cannot add a vault. The grant must also name the vault as an action target, which is a second, owner-signed list. A new vault means a new deployment and a renewal. |
| `deposit` / `mint`: `receiver == account` | The account's assets mint shares to the attacker. | 4626 credits shares to `receiver`, and the caller (the account) pays. |
| `withdraw` / `redeem`: `receiver == account` | The account's shares are burned and the assets sent to the attacker. | 4626 sends assets to `receiver`. |
| `withdraw` / `redeem`: `owner == account` | The account burns someone else's shares that were approved to it. | This is not theft from the account, but it would use the account as a relay for a third party's allowance. Refused so that every exit is the account's own position. |
| `approve(spender, _)` only when `target == vaultAsset[spender]` | A key approves the account's tokens to an attacker, or approves a listed vault for a token that is not its asset. | The spender must be a listed vault and the token its asset (read from `asset()` at construction). A standard vault pulls only from its caller inside `deposit`/`mint`, so the approval only feeds the checked calls above. |
| Any other selector on a vault: FAILED | Share `transfer`, `approve` of shares, or non-standard entry points (Aave's `depositATokens`, `redeemATokens`, `metaDeposit`). | Only the four 4626 calls. |

Not covered by the policy, and left to configuration and the engine:
- **Vault risk.** A listed vault that is upgraded (waBasUSDC is an upgradeable proxy) or whose curator misbehaves (MetaMorpho's markets) can lose the deposits. The policy cannot see that. The registry pins the codeHash and the implementation (#186 condition) and the engine checks liquidity before a redeem; neither is in this contract.
- **Approval amount.** It is not capped here. V2 also leaves approval amounts to the grant, and a V3-only grant has no UniActionPolicy. The exposure is a listed vault pulling more than the deposit, which a standard 4626 does not do. The engine should approve exact amounts.
- **No amount cap.** Deposits and redeems keep value in the account's own position, so there is no custody limit to enforce. The total cap model (engine-side cap, user-signed cap) is not affected.

## CCTP V2 bridge-out (`FAMILY_BRIDGE`)

The same rules as #213's `bridgeOutGrant`, decided in the policy instead of as UniActionPolicy param rules.

| Check | Threat | Why it holds |
|---|---|---|
| `target == TOKEN_MESSENGER`, selector `depositForBurn` only | A key calls `depositForBurnWithHook` (hook data runs on the destination) or another messenger. | One immutable messenger and one selector. |
| `destinationDomain == DESTINATION_DOMAIN` (Monad 15 on Base) | USDC is minted on a chain where the account does not exist or is not the same account. | Design D gives the account the same address only on the chains whose setup lists it. The domain is fixed at deployment. |
| `mintRecipient == bytes32(uint256(uint160(account)))` | USDC is minted to the attacker on the destination. | The same address on the destination is the same Safe (design D: byte-identical initializer, CREATE2). The left-aligned `bytes32(bytes20(account))` is a different recipient and is refused. |
| `burnToken == BURN_TOKEN` (USDC) | Another token is burned. | One immutable token. |
| `destinationCaller == 0` | A key pins a relayer it controls, which could stall the mint. | Open caller: anyone may relay the attestation. A pinned caller could only delay the mint, never redirect it, but it is refused anyway. |
| `maxFee == 0` | A key pays a relayer fee out of the burned amount. | No fee. |
| `minFinalityThreshold >= 2000` | Fast transfer (1000), which has a fee and different trust. | Standard only. |
| `amount != 0` | A zero burn spends usage. | Refused. |
| `approve` only of `BURN_TOKEN` to `TOKEN_MESSENGER` | An approval to anyone else. | The messenger pulls only from its caller inside `depositForBurn`. |

Not covered: the CCTP attestation itself (Circle), and the destination Safe's existence (what makes it always deployable is the T2 requirement below, "Binding requirement on T2"). Design D gives the same address, not a deployed Safe: the mint lands on the counterfactual address, and the account deploys there later with the same, frozen initializer. That deploy succeeds on any later day only if both of these hold:
- **Every contract the destination's session list names is live at the address embedded in it**: V3 for that chain, MamoruGasPolicy, TimeFramePolicy, SmartSession, the Safe stack, the chain init. For V3 this is a deployment rule, enforced by `script/DeployV3.s.sol`'s pinned init code hash and address per chain (test/DeployV3.t.sol fails on any rebuild that moves them): **V3-Monad is live at its pinned address before any Base account embeds it, and before any bridge-out grant is issued.**
- **No enable in that list reverts on state that changes after onboarding.** Measured for each piece the Monad list names (test/V3SetupFork.t.sol):
  - V3: setup mode, above. `V3CrossChainSetupFork`: Base onboards and burns 100 USDC to Monad; on Monad, 60 days later, with the WMON/USDC pool sold to the end of its curve and its observation ring short, the same Init in V2's encoding reverts on both live checks, and the Safe still deploys with the same initializer, at the same address, with its three Monad grants and the USDC. The vault and bridge inits read nothing live.
  - TimeFramePolicy (`0x8177451511dE0577b911C254E9551D981C26dc72`, runtime codehash `0xfe83529b…cd87c` on Base): its enable does not revert after `validUntil` (`test_vectorA_timeFrameEnableAfterExpiry`: deployed 400 days after onboarding with a 365-day window; the expired grant is enabled and validates nothing).
  - MamoruGasPolicy: its enable checks only the signed caps (non-zero, `maxFeePerGas >= maxPriorityFeePerGas`) and stores them per (ConfigId, multiplexer, account). No live read.
  - **ERC-7484 attestations: a real vector.** Safe7579's `installModule` calls `ModuleRegistry.checkForAccount(account, SmartSession, 1)` against the attesters the launchpad configured (traced in `test_vectorC_installModuleChecksTheRegistry`; with an attester that has attested nothing, the whole setup reverts with the registry's `0xe424f994`). If Rhinestone's attester revokes SmartSession on Monad, or its attestation expires, every not-yet-deployed account there reverts at setup, whatever V3 does.

Because the last vector is outside Mamoru's control, and new ones may appear, the destination branch is made best-effort in T2 (next section).

## Deployment

`script/DeployV3.s.sol`: CREATE2 through `ModuleRegistry.deployModule`, which also writes the ERC-7484 record. The constructor arguments for each chain are listed in that script; they differ, so Base and Monad get different V3 addresses (the registry is at the same address on both, the init code is not). The allowlist and the bridge (in `MamoruV3Routes`, created by V3's constructor) are part of the init code, so a different list gives a different address. `run()` deploys only with the pinned deployer, guardian and salt nonce, and only when the init code hash and the predicted address equal the chain's pins. Order: V3-Monad first, checked at its pinned address, then V3-Base, then grants. Nothing is mutable after deployment except the account state that owner-signed enables write, and the guardian's pause.

## Binding requirement on T2 (MamoruChainInit)

Coordinator decision (#116 T1 round 3; a permanent fund lock outranks griefing, Ot asked for top reliability):
- **The signup chain's branch stays strict**: any failure reverts the whole deployment (T0's strict `init`), so an account is never created on the chain the user signs up on without its grants, and a griefer can only waste their own gas.
- **Every non-signup branch (Monad today) is best-effort**: each SmartSession enable on it runs in try/catch, behind a `gasleft()` floor checked before the try (about the enable's own cost x 64/63 plus a margin, measured per list), so T0's griefing band (an empty setup under any limit from 1.77M to 15.34M) is closed. Because the registry check sits in `installModule` itself (vector above), the fallback must cover the install of SmartSession too, not only the enable data: the Safe then deploys without SmartSession, and the owner adds it later. The Safe always deploys at its address and the owner always controls the bridged funds; missing grants cost one tap.
- Bridge-out grants are issued only for accounts whose initializer follows this rule.

## ERC-7562

As in V2, validation reads storage outside the account (oracle, position manager, `vaultAsset` in MamoruV3Routes) and the timestamp, and writes account state in a layout that is not sender-associated (V2's `_spend`, `mapping(account => mapping(pool => …))`: slot `keccak(pool ‖ keccak(account ‖ n))`). So these ops are not public-mempool compatible, and Mamoru bundles its own userOps (spec 007 "ERC-7562"). The one write V3 adds at validation, `_pending`, is keyed pool first and account last (slot `keccak(account ‖ keccak(pool ‖ n))`), which is the associated form; it does not change the verdict, the other writes and reads above already decide it.

## Validation gas of the first priced use

A config enabled in setup mode runs the deferred checks inside the first swap, mint or increase's validation: one `slot0` read plus the M-5 tick walk, at most `bandTicks / tickSpacing + 1` steps per direction (two directions), each one a cold `ticks()` read of the pool. Measured on Base: swap validation 230k gas on first use against 101k after (WETH/USDC 0.3%, band 100, spacing 60); mint 161k on first use. The stables pool (band 10, spacing 1) walks at most 11 steps per direction. The bound for MAX_BAND (500) on a spacing-1 pool is about 1,000 cold reads, roughly 2.5M gas, still under MamoruGasPolicy's 3M `verificationGasLimit` cap but not by much: the operator must budget `verificationGasLimit` for the first priced use of each setup-mode config, and production bands (10 and 100) keep it under 0.2M.
