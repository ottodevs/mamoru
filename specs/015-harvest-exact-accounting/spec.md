# 015: Harvests checked against what the pool pays, and repeated discards stop and page

- Ticket: otto/mamoru#569 (P1). Related: #567 (discarded proposals held the vault yield unpriced), #401 (bundler
  rejection backoff, reused here), #429 (event-free simulation on Monad), spec 012 (harvest).
- Status: r1, 7 Dec 2026. Verified on a Base fork: [`results/fork-569-2026-12-07.md`](results/fork-569-2026-12-07.md).
- Delivery: PR A = parts 1 and 2 (HEA-R*, HEA-I*). PR B = parts 3 and 4 (HEA-B*, HEA-A*), stacked on A.

## Problem

Since 5 Dec 18:09 UTC no harvest of account 5a7e0026 (Base, Safe 0x5A7E…0026, NFT 6767647, USDC/cbBTC/500) has been
sent. The engine proposes one every review and the simulation check discards it:

```
harvest DECIDE_HARVEST -> op-153 discarded EHG_SIM_DELTA_MISMATCH USDC moved 1004274, the Collect paid 1004276
```

157 such discards since 1 Dec (156 of 5a7e0026, 1 of 5a7e0021). Every one cost a simulation, none paged anyone, and
the operator kept each op as `proposed` in `accounts.json`.

## Cause (verified on the fork)

A harvest is one `NonfungiblePositionManager.collect(tokenId, Safe, max, max)`.

1. The manager pokes the pool (`pool.burn(tickLower, tickUpper, 0)` when the NFT has liquidity), adds
   `floor((feeGrowthInside - nft.feeGrowthInsideLast) * nft.liquidity / 2^128)` to the NFT's `tokensOwed`, and asks
   the pool for all of it. Its `Collect` event carries the amounts **asked**.
2. The pool pays `min(asked, pool position tokensOwed)`. Its position is keyed by (owner = the manager, tickLower,
   tickUpper), shared by every NFT on that range, and floored the same way once per poke by **any** of those NFTs. Its
   `Collect` event carries the amounts **paid**.
3. `floor(a) + floor(b) <= floor(a + b)`: a pool position poked more often than one NFT on it ends up owing less than
   the NFT believes. The NFT's owed is set to zero after the collect anyway, so the shortfall is lost dust.

At block 67,315,592 the manager asks 941,659 USDC units and 1,990 cbBTC units; the pool owes and pays 941,657 and 1,990.
The pool position's liquidity equals the NFT's at that block, so the extra floors came from pokes of the same range by
another NFT that holds no liquidity there now. The engine's check (`engine.ts` `deltaMismatch`, harvest branch)
compares the Safe's `balanceOf` delta with the **manager's** Collect, so it fails by 2 units. It fails the same way on
every retry because nothing changes the pool position's shortfall until a collect drains it.

The same over-report sits in the income records: `harvestCollectsFees` (engine), `harvestRow` (projector, the Savings
Log `credited`) and `factsFromLogs` (operator `yield-receipts.ts`, the fee facts) all read the manager's Collect.

Uniswap v4: the engine has no v4 position (no PoolManager or v4 PositionManager in either registry; "V4" in the code is
`MamoruActionPolicyV4`). Out of scope; a v4 position would need its own spec, since v4 settles deltas, not a Collect.

## Owner direction (Ot, 7 Dec 2026)

Exact equality wherever the true amount can be derived on chain. Compute what is paid with the contracts' own math and
rounding. Keep a separate divergence guard that halts and alerts on any larger gap between what the manager reports and
what the pool pays, since a larger gap would mean a bug in a contract or in our reading of it. No blind tolerance.

## Part 1. Exact harvest accounting (PR A)

- **HEA-R1. What was paid.** For a harvest, "paid" is the pool's `Collect(owner, recipient, tickLower, tickUpper,
  amount0, amount1)` that the manager's `Collect` of the proposal's tokenId consumed: the nearest earlier `Collect` of
  the proposal's pool whose owner is the manager, with no other manager `Collect` between them
  (`@mamoru/projector` `collectPairs`; the check is `packages/scenarios/driver/harvest-collect.ts`). Exactly one manager Collect for the tokenId, and it
  must have its pool Collect; otherwise `EHG_SIM_DELTA_MISMATCH`, as today.
- **HEA-R2. Exact check.** Per token, the Safe's simulated `balanceOf` delta equals the pool's paid amount exactly. No
  other registry token moves; no position is created or burned. The pool Collect is the manager's (owner), pays the
  Safe, and is of the position's ticks when the engine knows them; the manager's Collect is to the Safe. Any miss:
  `EHG_SIM_DELTA_MISMATCH` with the numbers.
- **HEA-R3. Divergence guard.** Per token, `paid <= asked`, and `asked - paid <= HARVEST_COLLECT_GAP_MAX = 16` base
  units. Otherwise the op is discarded with the new code `EHG_COLLECT_DIVERGENCE`, which halts that harvest (HEA-B2) and
  pages at once (HEA-A2). It runs before HEA-R2's delta check, so a divergence is never reported as a mismatch.
  - `paid > asked` cannot happen in UniswapV3Pool.collect (it pays `min(requested, owed)`); seeing it means the events
    are not what we think they are.
  - Why 16: each unit of gap needs one floor on the pool position that this NFT did not share, i.e. one poke of the same
    tick range by another NFT between two pokes of this one. Production showed 2. Harvests run about every 15 min and
    the gap resets whenever a collect drains the pool position. 16 is worth at most 0.000016 USDC or 16 sats of cbBTC.
    Anything above it is not rounding. Raising it is a code change with this reasoning updated, never a setting.
- **HEA-R4. Contract math, offline.** The fork evidence predicts both numbers from state reads with
  `@mamoru/uniswap-v3/fees` (`feeGrowthInside`, `positionFees`, i.e. Position.update with FullMath floor and uint128
  owed), for the NFT and for the pool position after the poke, then `paid = min(asked, poolOwed)`. The prediction must
  equal the pool Collect, the manager Collect and the balance delta exactly (results, all three cases). The engine checks
  against the pool Collect from its own simulation, which is that same arithmetic run by the contracts; the offline
  predictor is the evidence and the basis for a log-free check (open question 2).
- **HEA-R5. Fees decision.** `harvestCollectsFees` compares the pool's paid amounts, not the manager's, with the
  principal owed. A harvest whose pool pays no fee above principal is `OP_DECISION_STALE`, as today.

## Part 2. Other exact guards and income records (PR A)

Audit of every equality check on simulated deltas (`engine.ts` at 4561b3de):

| Guard | Check | Exact on chain? | Verdict |
|---|---|---|---|
| `enter_swap` in | `delta(tokenIn) === -amountIn` (quote's size) | The router pulls exactly what the pool asks in its callback; for the prepared size and limit the quoter ran the same swap at the same block | Keep. A partial fill at the price limit is a real refusal |
| `enter_swap` out | `delta(tokenOut) >= amountOutMinimum` | Inequality | Keep |
| `vault_deposit` in | `delta(USDC) === -assets` | ERC-4626 `deposit(assets)` pulls exactly `assets` | Keep |
| `vault_redeem` in | `delta(shares) === -prepared shares` | `redeem(shares)` burns exactly `shares` | Keep |
| vault out | `>= preview` | Inequality | Keep |
| `bridge_out` | `delta(USDC) === -amount`, `DepositForBurn.amount === amount` | TokenMessengerV2 burns exactly `amount` (maxFee 0) | Keep |
| harvest | delta = manager Collect | **No**: the manager reports asked, not paid | Fixed by HEA-R1..R3 |
| `rerange` / `reduce` | deltas `>= 0` only | Inequality | Keep. Their income goes through HEA-I1/I2 |

Every exact input guard holds because the token moved is the call's own argument, pulled with one `transferFrom` of
that value, and no registry token (USDC, cbBTC, WETH, EURC, USDT, JPYT on Base; USDC, WMON, EURW on Monad; vault
shares gtUSDCp, waBasUSDC) charges a transfer fee or rebases. A token that does would break all of them; adding one to
the registry needs this table reviewed.

- **HEA-I1. Savings Log.** `harvestRow` (packages/projector) credits fees from the pool's paid amounts:
  `principal = min(pendingBefore, asked)` (the manager's own bookkeeping, which is what `pendingAfter` tracks),
  `fees = max(paid - principal, 0)` per token. `credited` and the conversion bound use those fees.
- **HEA-I2. Fee facts.** `factsFromLogs` (operator `yield-receipts.ts`) records `fee0/fee1` from the paired pool
  Collect's amounts, with the same principal rule; principal still freed and repaid by the manager's amounts.
  `FACTS_VERSION` stays 2: a bump re-reads every stored receipt, and the older-layout merge (`keepPrices`) keeps the
  stored per-position totals anyway, so history would not change. Facts already stored keep the manager's amounts; the
  gap only arises on a short pool, so at most a few units on a few past collects.
- **HEA-I3. Principal history.** `applyPrincipal` keeps the manager's amounts: it mirrors the manager's `tokensOwed`,
  which is what the manager pays principal from. Unchanged, with a test saying why.

Tests (PR A), each with the real numbers of op-149 and op-153:

- T1 the 5a7e0026 harvest passes: manager 941,659 / 1,990, pool 941,657 / 1,990, delta the pool's.
- T2 one unit more or less than the pool on either token: `EHG_SIM_DELTA_MISMATCH`.
- T3 a gap of 16 passes; 17, or the pool above the manager: `EHG_COLLECT_DIVERGENCE`.
- T4 the synthetic fork case (pool 1,000 against manager 941,659): `EHG_COLLECT_DIVERGENCE`.
- T5 no pool Collect, a pool Collect of another owner, recipient or ticks, two manager Collects, a third token moving.
- T6 `harvestCollectsFees` on the pool's amounts; `harvestRow` and `factsFromLogs` credit 941,657, not 941,659, and a
  collect after a decrease splits principal first.
- T7 one test per kept guard (swap in, vault deposit, vault redeem, bridge burn): exact passes, one unit off refuses.

## Part 3. Repeated identical simulation discards stop (PR B)

Today the engine's dedupe (`repeatsDiscard`) keys on the premise hash. A harvest's premise holds its accrued fees,
which grow every block, so the same failing harvest is proposed and simulated every review.

- **HEA-B1. Identity.** Two discards are identical when they are of the same proposal (`proposalKey`, kind and
  pool, plus its tokenId when it has one, so one position never holds another) and have the same code, and the code is
  a simulation verdict: `EHG_SIM_REVERT`, `EHG_SIM_DELTA_MISMATCH`, `EHG_COLLECT_DIVERGENCE`. Provider faults
  (`EHG_SIM_UNAVAILABLE`, `OBS_RPC_UNAVAILABLE`) never count. The detail text is not compared (its numbers move with
  the fees).
- **HEA-B2. Stuck.** After `SIM_DISCARD_STUCK_AFTER = 3` identical discards in a row of a key (about 45 min at one
  review per 15 min), the key is stuck: `decide` leaves it out of the candidates (its `skip` argument), so the next
  candidate (another position's harvest, an entry) is planned in its place and nothing starves behind it. `EHG_COLLECT_DIVERGENCE` makes it stuck at the first discard. Any other outcome of that
  key (inclusion, another code) resets the count. An exit (`reduce`, `rerange`, `vault_redeem`) is counted, reported
  and paged the same way but never held: it keeps being tried every review, since holding money in a position on a
  simulation verdict is worse than one more simulation.
- **HEA-B3. Re-arm.** A stuck key is proposed again only after a state change: a different fingerprint of (the whole
  policy, hashed with every setting, so a retune under the same policy id counts; the account's positions on that pool
  as tokenId, ticks and liquidity), or a new engine process (a deploy or restart: the state is in memory, and a deploy is
  how a fix arrives). Fees, prices and block numbers are not part of the fingerprint. Every review checks every stuck
  key, proposed or not, so a key whose position is gone (a re-range minted another) does not stay stuck. An inclusion
  of the key clears it. On re-arm the count starts at zero. Because fees and prices are outside the fingerprint, a held
  key is still probed once after 30 min, then after twice as long per probe that fails the same way, at most every 6 h; a
  failed probe stays in the episode. Any outcome that ends the streak (another code, a non-verdict discard, an op that
  was sent) ends the episode too, so a new streak opens a new episode with its own `since` and pages again. An exit that keeps failing stays one episode (its `since`
  does not move), so it pages once.
- **HEA-B4. Persisted as discarded.** The operator maps the engine's `discarded` to a stored `discarded` state (today
  `ENGINE_STATE.discarded = null`, so the row stays `proposed`), with its code. `OpView.state` gains `discarded`.
  A discard identical to the row right before it (same kind, step, pool and code) folds into that row's `count`, as
  `failed` rows do. `discarded` is never in flight (`inFlight` only holds `proposed`), and GET /ops leaves discarded
  engine rows out of the owner's history (only the debugging view, `all`, shows them). `opsRecent` in `/metrics`
  carries them, so `/ops` lists them with their code.
- **HEA-B5. Visible in /ops.** While any key is held as stuck, the account's engine health snapshot carries
  `waitCode = REVIEW_STUCK` and `waitSince`, whatever the latest review decided, which already reach `/ops` (D1 `operator_metrics_latest`). The operator's `/metrics` also carries
  `stuck: [{ key, code, count, since, detail, holds }]` and `simDiscardsLastHour`; the app stores only the fields it parses
  today, so showing those two in the `/ops` console is a follow-up in the app, not needed for this ticket.

## Part 4. One alert per stuck account (PR B)

- **HEA-A1. Path.** The operator's existing alert path: a `[alert]` line on stderr (`logErr('[alert]', …)`), forwarded
  to Mattermost by the ops alert forwarder. No new secret, no new channel.
- **HEA-A2. When.** Once when a key becomes stuck (HEA-B2), which for `EHG_COLLECT_DIVERGENCE` is its first discard.
  One line: account (8 chars) and chain, key, code, count, the last detail (redacted), and "held until its positions
  or policy change, or a deploy". Nothing while it stays stuck. When a re-armed key has an op included again, one
  plain `[engine …] … recovered` log line, not forwarded (as a relayer's recovery is logged today).
- **HEA-A3. No noise.** At most one alert per (account, key, code, since) while the process lives: the stuck state and
  its page are both in memory, so after a restart the key must fail N times again before it pages. The forwarder's
  own rate limit is not relied on.
- **HEA-A4. Counted.** `classifyEngineError` maps `EHG_COLLECT_DIVERGENCE` to `simulation_reverted` too, and each
  simulation discard is counted per account in the engine health tracker (`simDiscardsLastHour`), so
  `simulation_reverted` is finally read.

Tests (PR B): three identical discards stick a harvest and a fourth review does not simulate; a divergence sticks at
once; a different code or an inclusion resets; a new position fingerprint re-arms; `discarded` rows persist with
`count` and are not in flight; one `[alert]` per episode and one on recovery; provider faults never count.

## Acceptance

1. On the fork at block 67,315,592 the 5a7e0026 harvest passes the engine's check, and the delta, the pool Collect and
   the offline prediction are the same number (done: results file).
2. A case where manager and pool agree passes; a synthetic large gap halts with `EHG_COLLECT_DIVERGENCE` (done).
3. Savings Log and fee facts record what the pool paid.
4. A harvest that fails its simulation the same way three times is stuck, persisted as `discarded`, visible in `/ops`,
   and pages once; it re-arms on a state change or a deploy.
5. `bun run release:check` passes on both PRs; each PR has an APTO on its head.

## Deploy

Operator only. No D1 migration, no secret, no app or contract change. One operator redeploy after both PRs merge
(or after A alone: A by itself unblocks 5a7e0026). The first review after the deploy should send the 5a7e0026 harvest;
check its receipt for 2 units below the manager's Collect.

## Open questions for the owner

1. HEA-R3's bound of 16 units per token: accept, or prefer a smaller number with more halts on busy ranges?
2. Monad harvests cannot be simulated today (#429, no logs). With HEA-R4's predictor in the engine (six state reads per
   harvest), a harvest could be checked without logs. Worth a follow-up ticket?
3. HEA-B3 probes a held key after 30 min, doubling up to 6 h. Are those intervals right?
