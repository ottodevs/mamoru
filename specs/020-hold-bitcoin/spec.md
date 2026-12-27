# 020: The engine holds bitcoin (policy v9, `70 / 30`)

Ticket: otto/mamoru#618. Needs spec 019 (otto/mamoru#617), which decides who chooses, how and when.
Status: r1, 27 Dec 2026. Three owner decisions at the end.

## Decision (both partners, 23 Dec 2026)

`70 / 30` is 70 % USDC in the Stable vaults and 30 % cbBTC held on the Safe. The bitcoin is bought once and held. A price
move alone never makes the engine buy or sell.

**One sentence:** the owner signs a policy whose cbBTC the engine buys once, counts, and never sells unless the owner
withdraws, stops or chooses `100% vault`.

## State in code (`feat/617-strategy-operator`, on main `050c9174`)

- Buckets are pools or vaults. An idle volatile token is a leftover: `idleConvertOf` sells it, and `bucketValues` counts it in
  the total and in no bucket. Today the engine would sell the 30 % at the next review.
- Weights are read again at every review, so a token bucket with a weight of 30 % would be traded back to 30 % on every
  price move. That is the rebalancing the decision rules out.
- The engine already has a layer that the weights do not see: the savings books (`principalObs`, spec 012 SAV-R4).
- `MamoruActionPolicyV3` allows the swap of a pool both ways, to the Safe only, inside a price band and under a daily and a
  total limit in USDC. A session with that swap and no mint or increase is a list of actions: no new contract.
- A withdrawal that idle USDC and the vaults cannot cover sells **every** idle token whole (`reducePlan`), whatever is missing.
  A Stop sells all of them, which is right.
- Deposits are kept as rows, 10 minutes deep, each once by transaction and log index (`deposits.ts`). Nothing consumes them.
- The app shows idle cbBTC as money that waits, hides a swap with no mint after it, and has no row for a held token.

## Requirements

### The policy

- **HB-01** `conservador-live-v9` has Stable at 10000 in the vaults of v8, the other buckets of v8 at 0, no remote bucket, and a
  new field `hold: { token: cbBTC, pool: USDC/cbBTC/500, shareBps: 3000 }`. The field is absent from every other policy, so
  no other hash changes. `conservador-lab-v9` is its twin for forks.
- **HB-02** Its sessions: the vault grants of v8; for the hold pool, both approvals, the swap, decrease, collect and burn, and
  **no mint and no increase**; for the other pools, exit only. The limits of the hold pool come from its share: 60 % of
  the signed cap a day and 300 % per approval, buys and sells together.
- **HB-03** v9 is reached only by choosing `70 / 30` (ST-02), from v7 or v8, with one signature. It is never offered as an update
  and a Start never picks it.

### The held layer

- **HB-04** Under a policy with `hold`, everything but the hold step decides on the account **without** the held token and
  without the USDC reserved for it. No weight, band, idle sale, re-range or harvest sale can touch either. The cap
  counts both at their value today.
- **HB-05** Pool positions that v9 does not enter are emptied whatever their size, as under `vault`. A USDC/USDT position stays
  held until its own opt-in, as in v8, and counts on the Stable side.
- **HB-06** No setting sells the held token. The exposure setting below 10000, a scheduled entry pause of the bucket,
  a fall freeze and `strategy: 'unknown'` stop its **buys**; `unknown` stops the sale of an excess too. Leaving the chain still sells everything.

### The book

- **HB-07** The operator keeps one book per account in `accounts.json`: the choice it belongs to, its state (`opening`, `open`,
  `closing`), `due` (USDC still to spend on the token), `excess` (token still to sell), `arrived` (USDC not split yet) and
  the block up to which deposits were counted.
- **HB-08** A book opens for a **new row** of the choices table that names this policy, and for nothing else. A renewal, a
  restart, a new settings version or the same row again never opens one. With no row there is no book, and nothing is bought or sold.
- **HB-09** While `opening`, the pools are emptied, the cbBTC they return is kept, other tokens are sold and USDC waits. At the
  first review with nothing left to empty, the amounts are fixed **once**, at the TWAP: `due` = 30 % of the money the cap
  covers, less the cbBTC there is. If there is more cbBTC than that, the difference is the `excess`. The book is then `open`.
- **HB-10** `due` only goes down by what a confirmed buy spent, by a withdrawal (HB-15) or by cbBTC on the Safe that the book did
  not expect, at the TWAP. It only goes up by HB-13. It is never above the USDC the account has. The price of bitcoin never changes it.
- **HB-11** A buy is one swap no larger than what the pool takes inside the impact limit, `due`, and what is left of the daily
  limit, behind the price gates of every swap. If the Safe is short of USDC, the vaults pay it first, only for a
  swap that would pass its gates in that same review. Below the entry floor nothing is bought or reserved: the USDC goes to
  the vault and `due` waits for the next deposit.
- **HB-12** The strategy `vault` turns the book to `closing`: all the cbBTC is sold in slices, `due` is 0 and the USDC goes to the
  vault. Choosing `70 / 30` again opens a new book, and the cbBTC not sold yet counts in it.

### Money in and out

- **HB-13** **A deposit is split 70 / 30 as it arrives; what was there is not touched.** Each deposit counts once: the book moves
  its block mark and `arrived` in the same write. When the cap has room, 30 % of what fits goes to `due` and the rest to
  the vault. Money the cap leaves out waits in `arrived` until it fits. USDC of the account that comes home from another chain counts the same.
- **HB-14** With idle USDC above the vault's deposit floor, the review reads the deposits before it places anything, and a transfer
  that is not final yet waits. A deposit that the scan missed goes to the vault whole. It is never counted twice.
- **HB-15** **A withdrawal takes from both sides in the proportion they have today.** First the USDC in `arrived`. Then, for the
  rest, the held side gives its share: from `due` first, then selling cbBTC for what is missing and no more; the vault
  gives the other part. The owner sees the bitcoin that will be sold before signing. What the withdrawal takes from the book is stored in the operation
  and applied when it confirms. `savings` in the existing choice of where to take it from still means the vault only.
- **HB-16** A withdrawal that one side cannot cover takes the rest from the other. A cbBTC part below the sale floor comes from the
  vault. The largest withdrawal the app offers counts the cbBTC.
- **HB-17** A Stop sells all the cbBTC, as it does today, and ends the book.

### When something is wrong

- **HB-18** If the book cannot be read, or the cbBTC on the Safe is below what the book expects with no operation that explains it,
  the account buys nothing and sells nothing by itself, its USDC goes to the vault, and the operator raises an alert.
  Withdrawals and Stop still work.
- **HB-19** An `opening`, `closing` or `due` above the floor that lasts more than 24 hours is reported with its reason. The move is
  finished (ST-08) when the book is `open` with `due` and `excess` below their floors.

### What the owner sees

- **HB-20** Positions has a row for the bitcoin: amount, value and share of the account, with no rate. It is never shown as idle
  money or as money that waits. The rate of the account counts the bitcoin at 0 %.
- **HB-21** The change of the bitcoin's price is in the price row of the result, never in Earned, and pays no fee.
- **HB-22** History shows a buy after a deposit as an entry of its own (`Bought 0.0003 cbBTC with 30 USDC`). The ones of a change of
  strategy are steps of its entry (ST-15).
- **HB-23** The report and Stats name it held bitcoin, not idle.

## Worked example

| Moment | Vault | cbBTC | Trades |
|---|---|---|---|
| Opens with 10,000 USDC | 7,000 | 3,000 | buys 3,000 once |
| Bitcoin +50 % | 7,000 | 4,500 | none |
| Deposit of 1,000 | 7,700 | 4,800 | buys 300 |
| Withdrawal of 2,500 (a fifth) | 6,160 | 3,840 | sells 960 |
| Changes to `100% vault` | 10,000 | 0 | sells 3,840 in slices |

Swap costs and interest left out.

## Scenarios

- **H-01** (HB-05, HB-09) A v8 account at 50/25/25 signs v9: it ends with no pool position, no WETH above dust, cbBTC within 1 % of 30 % of
  the total at the TWAP of the review that fixed the amounts, and the rest in the vault.
- **H-02** (HB-04, HB-10) With H-01 done, bitcoin goes +50 %, then -50 %: zero operations. The same move half way through the
  buy: the USDC spent in total does not change.
- **H-03** (HB-08) A restart, a renewal, a cap change, a new settings version and the same payload served again: no book opens.
- **H-04** (HB-13, HB-14) A deposit of 1,000 buys 300 and puts 700 in the vault, once, also with a restart between the two and
  with the deposit log served twice. One of 2 USDC goes to the vault. One above the cap waits, and is split when the cap rises.
- **H-05** (HB-15, HB-16) A withdrawal of a fifth sells a fifth of the cbBTC, not all of it. One in the middle of the buy lowers `due`.
  One that fails changes nothing in the book. The largest one offered goes through.
- **H-06** (HB-12) `100% vault` sells all the cbBTC, in more than one swap when the pool takes less, and over more than one day
  when the daily limit is short. `70 / 30` again in the middle keeps what is left and buys the difference.
- **H-07** (HB-06) Exposure at 0, an entry pause, a fall freeze and an unknown strategy: no buy and no sale.
- **H-08** (HB-17) Stop on an account with cbBTC leaves USDC only, in one signature.
- **H-09** (HB-18) An empty, a corrupted and an older `accounts.json`: no buy, one alert. A withdrawal goes through.
- **H-10** (HB-02) On a fork with the deployed contract: the hold session swaps both ways and closes an old position. It cannot mint,
  add liquidity or send the tokens anywhere else.
- **H-11** (HB-11) The pool price is away from the TWAP: no buy and no vault redeem to fund one.
- **H-12** (HB-03) An account outside the `strategies` scope, one on v6 and a Start: v9 is refused or not offered.

H-01 to H-08, H-10 and H-11 run on a fork with the same `decide` as production.

## Threats

- **A second buy** is the dangerous failure: it would put the owner's savings in bitcoin. A book opens only for a new row
  (HB-08), its amount is fixed once (HB-09), cbBTC it did not expect lowers it (HB-10), and the signed total limit stops the rest.
- **A compromised Worker** could serve new rows to make the engine sell and buy again. The daily limit on chain bounds it to 60 % of
  the cap a day, at the cost of the swaps. Funds never leave the Safe.
- **A sandwich** on a buy: the minimum out, the price band on chain and the impact limit, as for every swap today.
- **cbBTC is a token issued by Coinbase**, not bitcoin on its own chain. If it stops being worth one bitcoin the engine does nothing
  (HB-06): the owner decides. The review says who issues it.
- **A large rise** makes the sale to `100% vault` slower, because the daily limit is set in USDC when the owner signs.

## Changes to spec 019

Applied to its text in the pull request of T1, in agreement with whoever holds it then.

- ST-01: a "token bucket" is the `hold` of this spec; `vault` closes its book (HB-12).
- ST-07: "any of them can lower it" means pools; for the held token a setting stops buys and never sells (HB-06).
- ST-08: `70 / 30` is finished as HB-19 says.

## Tasks

One PR each, in this order. None deploys, turns the flag on or changes a live account. All after otto/mamoru#617 T3.

1. **T1, policy** (HB-01 to HB-03): the field, v9 and its twin, grants and limits. Accepts H-10.
2. **T2, decide** (HB-04 to HB-06, HB-09 to HB-12): the layer, the emptying and the hold step, with the book as input. Accepts H-02,
   H-07 and H-11 as decide tests.
3. **T3, book** (HB-07 to HB-10, HB-13, HB-14, HB-18, HB-19): keep, open, count deposits, reconcile, report. Accepts H-03, H-04, H-09.
4. **T4, money out** (HB-15 to HB-17): withdrawal and Stop. Accepts H-05, H-08.
5. **T5, the way in** (HB-03): the renewal to v9 by choice and its check in the Worker, with T7 of spec 019. Accepts H-12.
6. **T6, fork run** of the whole life of an account. Accepts H-01, H-06.
7. **T7, app** (HB-20 to HB-23): Positions, rate, result, History, report, Stats and the withdrawal review.

T1 to T7 are on beta, for the accounts of the team, before anyone else sees `70 / 30`.

## Owner decisions still open

1. **Withdrawals.** Recommended: from both sides, as HB-15. Taking the vault first is simpler to explain, but someone who takes out
   half of the account would be left with 60 % in bitcoin without having chosen it.
2. **Deposits.** Recommended: split 70 / 30 as they arrive, as HB-13, not to restore the mix. After a rise the share of bitcoin stays above 30 %.
3. **Emergencies.** Recommended: Mamoru never sells the bitcoin by itself, not even in a crash (HB-06). The owner always can, with one
   tap on `100% vault`.
