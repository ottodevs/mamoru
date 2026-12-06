# Which engine rules are implemented, per bucket

Derived from code at `origin/main` 47891338 (6 Dec 2026), not from the specs. Paths are relative to the repo root. Answers otto/mamoru#76 (F-34 and the questions behind it).

Live policy today is `conservador-live-v8` (`packages/policy/src/policies-v8.ts:37`). Buckets there: `stables` 50 % (lending vaults, no pool), `risk` 25 % (WETH/USDC, shown as Balance, Mercenary in the Packaging rules), `btc-usdc` 25 % (USDC/cbBTC, Bluechip), and `stables-lp` at 0 % (the old USDC/USDT pool, held until the owner opts in to its exit). Bucket names in the Packaging rules map as stables = Stables, btc-usdc = Bluechip, risk = Mercenary (`specs/004-loss-control/spec.md:433`). v8 has no Monad bucket. Older accounts still on v6 also have a remote Growth bucket on Monad; it is not covered here.

Cells: **yes** = runs in `decide` and acts; **partial** = runs but does less than the rule name suggests (said in the note); **no** = not built, or built only in the Lab (never set on a live policy); **n/a** = the bucket has no such thing (a vault has no pool, price range or fall).

| Rule | stables (vaults) | btc-usdc (Bluechip) | risk (Mercenary) | Code | Flag / setting |
|---|---|---|---|---|---|
| Collect fees from a position | n/a (vault interest is the share price). Held `stables-lp` positions: yes | yes | yes | `packages/decide/src/harvest/index.ts:31` (`harvestOf`), called at `packages/decide/src/index.ts:147` | Collects when fees are worth over 3x the op cost: `harvest.costFactorBps` 30000 in the signed policy (`packages/policy/src/policies-v4.ts:46`) |
| Sell collected volatile to USDC | n/a | yes | yes | `harvest/index.ts:110` (`harvestSaleOf`); idle leftovers `rerange/index.ts:369` (`idleConvertOf`) | Waits until the sale is worth 50x its op cost, or 7 days old and worth 1x (`policies-v7.ts:71`, `HARVEST_SALE_AGE_SECONDS`) |
| Move the USDC to savings (stables vault) | yes: `savingsSweepOf` deposits pending savings once above the sweep floor | n/a | n/a | `packages/decide/src/savings/index.ts:68` | None to turn off; floor `SWEEP_FLOOR_BPS` = 5 bps of the account |
| Exit when pool TVL or liquidity drops | no | partial | partial | Shadow only: `packages/decide/src/shadow-pool-stats.ts:34` (TVL down 12 % in 1 d, 20 % in 7 d, 30 % in 30 d; low volume) and `shadow-pool-depth.ts:93` (exit slippage). They write `Decision.shadowRisk`, outside the decision hash; nothing is sold or reduced because of them | `policy.shadow` lists `packaging:tvl`, `packaging:eel` (`policies-v4.ts:58`, inherited by v8). `packaging:price-impact` and `packaging:depeg` are listed but no code reads them |
| Hold new money after a fast price fall (fall freeze) | n/a | yes, but off by default | yes, but off by default | `packages/decide/src/guard/index.ts:61`; settings overlay `packages/policy/src/engine-settings.ts:444-449`; price history read `apps/mamoru-operator/src/operator.ts:3073`. It stops new entries and top-ups only; positions stay | /ops engine setting `guard.enabled`, default `false` (`engine-settings.ts:121`). Thresholds `FALL_FREEZE_DEFAULTS`: btc 7 % fall and 80 % vol, risk 9 % and 100 % (`policies.ts:206`). I did not read the live D1 value |
| Exit on stables depeg; staged exit on a fall from the 7-day high | no | no (Lab) | no (Lab) | `guard/depeg.ts:48`, `rebalance/staged.ts:45`: built and tested, but `depegGuard` and `stagedExit` are set on no live policy | None live. Lab policies only |
| Out of range: re-range, or hold | n/a. `stables-lp` (pref 0): hold, never re-ranged (`DECIDE_RANGE_EXIT_ONLY`) | yes | yes | `rerange/index.ts:110` (`rerangeOf`; exit-only hold at :115). Holds with a code on cooldown, weekly cap, below cost, or no fee history. Re-range runs when the price leaves the range or is within 10 % of an edge (`EDGE_BPS`, :54) | `range.adjust` = `on_out_of_range`, cooldown 900 s (`policies-v4.ts:47`). /ops `rerange` setting: lazy mode and `maxPerWeek` (`engine-settings.ts:404`), default none |
| Pool entry gate | partial: vault deposit needs a live session, vault room and gas reserve; no pool identity or price check | yes | yes | `packages/decide/src/gates/index.ts:21` (pool identity), `:41` (TWAP present, spot within `maxTwapDeviationTicks` of TWAP, gas reserve, live session), `allocate/index.ts:189`. There is no TVL or liquidity floor on entry: every policy pool is one Mamoru chose (`decide/src/index.ts:246` comment, D15) | Depth sizing /ops `depth` (`depth/index.ts:38`, default off, so entries are not cut to pool depth); account cap /ops `capUsdc` (`cap.ts:26`); scheduled pause /ops `entryPause` (`guard/pause.ts:11`) |
| Rebalance to target weights | yes: over-weight redeemed (`vaultRedeemOf`, `rerange/index.ts:314`) | yes | yes | Top up the most under-weight bucket: `allocate/index.ts:189`, band 3 % (`rebalanceBandBps`). Reduce an over-weight bucket past a 5-point drift: `rerange/index.ts:251` (`reduceOf`, `DRIFT_BPS` :56) | Band and preferences in the signed policy. Volatility-target and CPPI weights (`rebalance/weights.ts:34`) are Lab only |
| Stop (owner exits everything) | yes | yes | yes | Engine halts while a stop or migration is in flight: `decide/src/index.ts:260` (`DECIDE_PAUSED`), fed by `operator.ts:5160` and `:10345`. The Stop transaction (revoke sessions, close positions, redeem vaults, swap back to USDC) is `packages/account/stop/index.ts:105` (`buildStop`) | Owner action. `intents.exitRequested` is hard-coded `false` in the operator (`operator.ts:10345`), so only its stop and migration hold feeds the pause |
| Leave a whole chain | n/a | yes | yes | `guard/chain-exit.ts:22` (`chainExitStep`): positions out in full, volatile sold to USDC, in slices to the depth limit | /ops `chainExit` setting (`engine-settings.ts:480`, `chainExitOf`) |

## What this says for F-34

- Harvest to USDC: yes, in btc-usdc and risk. The USDC then goes to the stables vault by the sweep.
- TVL and liquidity exit alerts: they run in all three pools' buckets as a shadow signal only. Nothing exits on them. No bucket has an automatic TVL or liquidity exit.
- Price-based protection (fall freeze) exists for btc-usdc and risk, only freezes new money, and is off until the /ops `guard.enabled` setting is on. The stables depeg exit exists only in the Lab.

## Gaps worth a ticket (not opened here)

1. Shadow signals never act: decide whether TVL or liquidity drop should reduce or exit a pool.
2. `packaging:price-impact` and `packaging:depeg` appear in `policy.shadow` but nothing evaluates them.
3. `intents.exitRequested` is never true in the operator.

## Tests per rule (all under `packages/decide/src/`)

`harvest.test.ts`, `harvest-sale.test.ts`, `savings.test.ts`, `shadow-pool-stats.test.ts`, `shadow-pool-depth.test.ts`, `guard/guard.test.ts`, `rebalance/round3.test.ts`, `rerange/rerange.test.ts`, `rerange/churn.test.ts`, `allocate.test.ts`, `depth.test.ts`, `cap.test.ts`, `entry-pause.test.ts`, `vault.test.ts`, `chain-exit.test.ts`. "Running in production" per rule was read from policy and settings defaults only, not from the live operator.
