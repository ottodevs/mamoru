# 020: The engine holds bitcoin (policy v9, `70 / 30`)

Ticket: otto/mamoru#618. Needs spec 019 (otto/mamoru#617), which decides who chooses, how and when.
Status: r6, 27 Dec 2026, implemented as written here (r5 had four rounds of review by two models of different families). Three owner decisions at the end.

## Decision (both partners, 23 Dec 2026)

`70 / 30` is 70 % USDC in the Stable vaults and 30 % cbBTC held on the Safe. The bitcoin is bought once and held. A price
move alone never makes the engine buy or sell.

**One sentence:** the owner signs a policy whose cbBTC the engine buys once and holds, and that is sold only when the owner
withdraws, stops or chooses `100% vault`.

## State in code (`feat/617-strategy-operator`, on main `050c9174`)

- Buckets are pools or vaults. An idle volatile token is a leftover: `idleConvertOf` sells it, and `bucketValues` counts it in
  the total and in no bucket. Today the engine would sell the 30 % at the next review.
- Weights are targets, read again at every review: past its band, a token bucket at 30 % would be traded back to 30 %. That is
  the rebalancing the decision rules out.
- The engine already has a layer that the weights do not see: the savings books (`principalObs`, spec 012 SAV-R4).
- `MamoruActionPolicyV3` allows the swap of a pool both ways, to the Safe only, inside a price band and under a daily and a
  total limit in USDC. A session with that swap and no mint or increase is a list of actions: no new contract.
- A withdrawal that idle USDC and the vaults cannot cover sells **every** idle token whole (`reducePlan`), whatever is missing.
  A Stop sells all of them, which is right.
- Deposits are read by block range, 10 minutes deep, and kept as rows for History (`deposits.ts`): at most 200, and a gap
  longer than a day is skipped. No money decision uses them.
- The engine works on one operation at a time, and derives its books (`harvested.ts`, `savings.ts`) from the stored operations
  up to the block the balances were read at. No counter can be out of step with them.
- The chain counts the operations of an account: one counter for those the owner signs, one for each session lane of the engine
  (EntryPoint nonces), one for transactions of the Safe itself (`Safe.nonce`). None goes back unless a block is replaced.
- The app shows idle cbBTC as money that waits, hides a swap with no mint after it, and has no row for a held token.

## Requirements

### The policy

- **HB-01** `conservador-live-v9` has Stable at 10000 in the vaults of v8, the other buckets and limits of v8 at weight 0, no
  remote bucket, and a new field `hold: { token: cbBTC, pool: USDC/cbBTC/500, shareBps: 3000 }`. The field is absent from
  every other policy, so no other hash changes. `conservador-lab-v9` is its twin for forks.
- **HB-02** No session can mint or add liquidity. The one of the hold pool swaps both ways and closes old positions; its limit is 60 %
  of the signed cap a day and 300 % per approval, buys and sells together. The WETH exit is held to WETH -> USDC by its own
  rules, because the hold session leaves a USDC allowance on the router that all of them share. The USDC/USDT exit is as in v8: it can swap both ways, in a band around 1:1.
- **HB-03** v9 is reached only by choosing `70 / 30` (ST-02), from v7 or v8, with one signature that admits every open position.
  It is never offered as an update and a Start never picks it. An account with money on another chain brings it home first.

### The held layer

- **HB-04** The held token is all the cbBTC on the Safe, whoever sent it. Under a policy with `hold`, everything but the hold
  step decides on the account without it and without the USDC reserved for a buy (HB-11): weights, idle sales, harvest sales
  and vault deposits. For all of them the cap counts both as placed, at their value today.
- **HB-05** The pools of v9 are being left: no entry, re-range or merge, and they are emptied whatever their size. A position not worth
  its operation is left there and holds nothing back. A USDC/USDT position stays until its own opt-in, as in v8, and
  counts on the Stable side.
- **HB-06** By itself the engine sells the held token only under `vault` or when the chain is being left. No setting sells it: the exposure
  setting below 10000, an entry pause, a fall freeze and `strategy: 'unknown'` only stop its **buys**.

### The buy

- **HB-07** One number says what is left to buy: `due`, in USDC. The operator stores what opened it and which deposits it counted; what
  was spent or withdrawn is derived from the stored operations, each once, up to the block the balances were read at. An
  operation is stored before it is sent. What lowers `due` counts as soon as its block is seen; what raises it, ten minutes deep.
- **HB-08** `due` opens at the first review where the account runs the policy its newest row names, if none is open and no earlier one
  carried that row or a later one. The same strategy chosen again, a renewal, a restart or a new settings version keep the
  one there is. With no row, nothing is bought.
- **HB-09** It is fixed **once**, when the pools are empty (HB-05): 30 % of the account at the TWAP, less the cbBTC there is. If there
  is more cbBTC than that, `due` is 0 and nothing is sold. It is never fixed above the USDC on the Safe and in the vaults, savings books apart. All of
  it is read at one block, and that block is the deposit mark. It waits while an operation is unsettled, a deposit above the entry floor is less than ten minutes
  deep, or a balance, a vault, a position or the price could not be read: missing is unknown, never zero. The
  account is what this Safe holds outside the savings books (spec 012). Until it is fixed, the freed USDC waits.
- **HB-10** After that, only four things change it: the USDC a confirmed buy spent, a withdrawal (HB-14), a deposit (HB-13) and the lowering below.
  **The price of bitcoin never does.** Wherever it is used, it is the lower of that number and the USDC on the Safe and in the vaults, savings
  books apart. A vault that cannot pay today makes the buy wait and changes nothing. If that USDC, at what the vaults hold and not at what they
  can pay today, is below `due`, `due` is lowered to it for good. A balance that cannot be read lowers nothing.
  **It can never be more than 30 % of what the account holds that is not bitcoin**, savings books apart: every rule here keeps it at or
  under that. It is checked before each buy and each withdrawal against the balances on chain and the savings books. Above it (1 % of margin, for rounding) nothing is bought and HB-17
  applies: the book is wrong, or a vault lost money. Passing it does not show that the book is right.
- **HB-11** A buy is one swap, no larger than `due`, the pool inside the impact limit, the room in the cap and what is left of both signed
  limits as the contract counts them, behind the price gates of every swap. It waits while an operation of the engine or of the owner is unsettled:
  one that is not on chain stays so until another with its nonce is, or it can no longer execute.
  USDC that comes out of a vault or an emptied pool needs no room in the cap: it was placed already. If the Safe is short of USDC the vaults pay first, all that `due` needs and the limits let through, only for a swap that would pass its gates in that same review.
  USDC on the Safe above the cap pays no buy: the vaults do. The USDC of
  `due` is reserved for a day from when it is on the Safe; after that it goes to the vault and `due` waits. Only a deposit that brings at least as much as was left starts the day again. What a deposit brings is reserved only
  within the room in the cap; once reserved, its swap needs none. Below the entry floor nothing is
  reserved or bought, and `due` adds up until it is worth its gas.
- **HB-12** `vault` ends `due` and, once no buy is unsettled, sells all the cbBTC in slices. The USDC goes to the vault. `70 / 30` again opens a new `due` once
  the last sale is settled, and the cbBTC not sold yet counts in it.

### Money in and out

- **HB-13** **A deposit is split 70 / 30 as it arrives; what was there is not touched.** 30 % of each deposit goes to `due` and the rest
  to the vault. Deposits are counted by whole block ranges, 10 minutes deep and with no unsettled operation in them, from the
  mark on; the mark and the sum are written together. A transfer at or below the mark never counts, whenever it is seen.
  What a withdrawal took from a deposit not counted yet (HB-14) comes off it once, when both are in, and never off one that came in after it was prepared.
  No deposit is counted while an operation of the account is unsettled, a withdrawal and a Stop too. Harvested fees are not deposits.
  With idle USDC above the vault's floor, the review reads the deposits before it places it. What the scan skipped goes to the vault whole.
  A scan that does not answer in ten seconds holds no review back: the money goes to the vault, and the buy is paid from there once the deposit is counted.
  A withdrawal counts the deposits up to the block its balances were read at. If the logs do not answer, the USDC on the Safe that is not `due` counts as a deposit not counted yet.
- **HB-14** **A withdrawal takes from both sides in the proportion they have.** The held side is the cbBTC at the TWAP plus `due`; the
  other is the rest of the account, savings included, which leave first as today (SAV-R5). The held side's part
  of everything that leaves, fee included, comes from `due` first and then from selling cbBTC, as little as the signed
  minimum allows. The vault gives the rest. If one side cannot, the other covers it. A part below the sale floor (1 USDC) comes from
  the vault. With a vault that does not answer the proportion is not known: the withdrawal takes from `due` alone, and cbBTC only covers what USDC and the vaults cannot pay. The owner sees the bitcoin to be sold before signing. What it takes from `due` counts when it confirms.
  What fits in what is left of a deposit not counted yet, after what earlier withdrawals took from it, comes whole from the USDC and the vault, and
  the operation says how much; only what is above it is split. An account that holds bitcoin sees one largest amount, not the two of `savings`.
  The account has one of these at a time: a buy, a sale, a withdrawal or a Stop. While one is unsettled no other is stored, and what
  is not stored is not sent. If less is left of `due`, or of the deposits there were when it was prepared, than a withdrawal takes, or a buy or a sale was stored since it was prepared, or the
  check of HB-17 answers differently, it is not sent: the app prepares it again and the owner signs the new one. A Stop does not depend on the
  deposits. One that only revokes, with nothing to sell, is never held back.
- **HB-15** No withdrawal sells more cbBTC than it needs. Before `due` is fixed, under `vault` or with the state in doubt (HB-17), it takes
  USDC and the vaults first and sells cbBTC only for what is missing. `savings` in the existing choice of source means what it means today and never sells cbBTC. The largest
  withdrawal offered counts the cbBTC at its signed minimum and is 99 % of the total, as on every account.
- **HB-16** A Stop sells all the cbBTC, as it does today, and ends `due`. If the account starts again, its row names a policy it
  does not run, so it buys nothing (ST-06) until the owner chooses again.

### When something is wrong

- **HB-17** The book keeps the counters of the account's operations on chain: the owner's, the engine's and the Safe's. They start at the
  block of the approval of v9; from there only a stored operation moves them. Every operation of the app is stored before it is sent and uses one of the
  three. Before a buy, and before a withdrawal is prepared, each has to be where the stored operations leave it. If one is ahead, the chain has an
  operation the book does not know: a state file older than the chain, or a transaction signed for the Safe in another wallet app. Then, or if
  the book is missing or cannot be read, the account buys nothing, its USDC goes to the vault and an alert is raised. Withdrawals (as HB-15), `vault` and
  Stop still work. A person clears it with the `due` that was left, 0 when that cannot be shown; the counters and the deposits start again at that
  block. The owner does not have to choose again. An owner operation whose outcome was never read stops counting as unsettled after a day, or
  once the Safe is past its nonce and thirty minutes went by, a signer changed or another operation of the app took that nonce.
  One that reverted whole took none, and a change of signers counts once its receipt says it ran.
  **Whoever restores a state file marks its books in doubt before the operator starts**, and clears them once no operation sent before can still execute: the engine's
  expire; a withdrawal or a Stop is over when its Safe nonce is used, or when the relayer's own record shows that none was sent.
- **HB-18** When what is left of the approval's total cannot pay `due` or sell the cbBTC, waiting does not help: the app offers the renewal,
  which keeps `due`. The review of a change says so beforehand.
- **HB-19** The move is finished (ST-08) when no pool is left to empty, no WETH is worth its sale, `due` is fixed and below its floor, the
  USDC is in the vault and no operation is unsettled. A deposit
  later does not reopen it. A `due` or a sale that waits more than a day is reported with its reason. An amount not fixed after a day is
  reported to ops only: the owner has nothing to do about it.

### What the owner sees

- **HB-20** Positions has a row for the bitcoin: amount, value and share of the account, with no rate. It is never shown as idle
  money or as money that waits. The rate of the account counts the bitcoin at 0 %.
- **HB-21** The change of the bitcoin's price is in the price row of the result, never in Earned, and pays no fee.
- **HB-22** History shows a buy after a deposit as an entry of its own (`Bought 0.0003 cbBTC with 30 USDC`). The ones of a change of
  strategy are steps of its entry (ST-15).
- **HB-23** The report and Stats name it held bitcoin, not idle.

## Worked example

Cap of 15,000. Swap costs and interest left out.

| Moment | Vault | cbBTC | Trades |
|---|---|---|---|
| Opens with 10,000 USDC | 7,000 | 3,000 | buys 3,000 once |
| Bitcoin +50 % | 7,000 | 4,500 | none |
| Deposit of 1,000 | 7,700 | 4,800 | buys 300 |
| Withdrawal of 2,500 (a fifth) | 6,160 | 3,840 | sells 960 |
| Changes to `100% vault` | 10,000 | 0 | sells 3,840 in slices |

## Scenarios

- **H-01** (HB-05, HB-09) A v8 account at 50/25/25 signs v9: no pool position above dust, no WETH above dust, the USDC spent
  equals the `due` that was fixed, the rest is in the vault, and at a still price the cbBTC is 30 % of the account within 1 %.
- **H-02** (HB-10) With H-01 done, bitcoin goes +50 %, then -50 %: zero operations. The same move half way through the buy: the
  USDC spent in total does not change.
- **H-03** (HB-08, HB-09) A deposit made 3 minutes before the amounts would be fixed: they wait for it, and it is counted once. If its
  block is replaced and it is gone, it was never counted.
- **H-04** (HB-08) A restart, a renewal, a cap change, a new settings version, the payload served again and `70 / 30` chosen twice:
  no new `due`.
- **H-05** (HB-13) A deposit of 1,000 buys 300 and puts 700 in the vault, once, also with a restart between the two, with two in the same
  block and with the vault redeem that funds a buy in the same range. One of 2 USDC goes to the vault, and its 0.60 adds up.
  One of 10,000 withdrawn whole three minutes later adds nothing to `due` and sells no cbBTC.
- **H-06** (HB-14, HB-15) A withdrawal of a fifth sells a fifth of the cbBTC, plus what its slippage allowance asks for. One in the middle of
  the buy takes `due` first. One that fails changes nothing. One prepared before a buy, before the amounts are fixed or before a deposit is counted, and signed after, is
  not sent and is prepared again, also while that buy is on its way; a Stop too. One sent before a deposit is
  counted and confirmed after: the deposit is counted after it, less what it took. The largest one offered goes through.
- **H-07** (HB-12) `100% vault` sells all the cbBTC, in several swaps and days when the pool or the limit asks for it. `70 / 30` again
  in the middle, with a sale on its way, waits for it and buys only the difference.
- **H-08** (HB-06, HB-09) Exposure at 0, an entry pause, a fall freeze, an unknown strategy, and an account that opens with more than
  30 % in cbBTC: no sale, and no buy.
- **H-09** (HB-16) Stop on an account with cbBTC leaves USDC only, in one signature. Started again, it buys nothing.
- **H-10** (HB-02, HB-03) On a fork with the contract that is live: the hold session swaps both ways and closes two old positions. It
  cannot mint, add liquidity or send anything elsewhere, and no session buys WETH with the allowance it left. The approval fits one transaction.
- **H-11** (HB-11) The pool price is away from the TWAP: no buy, and no vault redeem to fund one. It moves away between the redeem and
  the swap: no second redeem.
- **H-12** (HB-03) An account outside the `strategies` scope, one on v6, one with money on another chain and a Start: v9 is refused or not offered.
- **H-13** (HB-17) A state file from before the buy, with bitcoin at half the price: no buy and one alert. The same with one from before a
  withdrawal that took from `due`, from before a renewal, from before the approval of v9, with an empty one, and after a transaction made from
  another wallet app. A buy that reverts, a cap change and a renewal with `due` open raise none.
  A vault that loses 2 % before the first buy raises one: a person looks first. Under the alert a withdrawal goes through and sells only
  what it needs.
- **H-14** (HB-18) The approval's total runs out in the middle of a sale: the app asks for the renewal, and after it the sale ends.
- **H-15** (HB-20 to HB-23) 7,000 in a vault at 5 % and 3,000 in cbBTC show 3.5 %. A rise of 1,500 adds nothing to Earned or to the fee.

H-01, H-04 to H-07 and H-09 are one run on a fork with the live operator (`e2e-hold`), and H-10 another with the live contract (`t13-fork`). The rest are
tests over the same `decide` and operator code as production.

## Threats

- **A second buy** is the dangerous failure: it would put savings in bitcoin. `due` opens once per change of strategy (HB-08), is fixed
  once (HB-09), counts each deposit once (HB-13), and a state older than the chain buys nothing (HB-17). HB-10 bounds what is left: a whole
  30 % bought again never passes it, a smaller stale `due` can. The limit on chain does not replace any of them: a day of it is two whole buys.
- **A block replaced more than ten minutes after it was made** could leave a deposit counted that is not there: 30 % of it is bought.
- **A compromised operator** can prepare a change with limits of its own. The Worker builds the transaction again and refuses another policy, term, cap
  above the maximum, Safe nonce, session left enabled or guardian pause not told. The cap and the prices that size the swap limits are the operator's word, as
  in every renewal today, and it holds the engine keys already.
- **A leaked session key** can turn USDC into cbBTC and back inside the price band, up to the limit. It cannot take either out of the Safe.
- **A compromised Worker** could serve new rows to make the engine sell and buy again. It can also put
  an account back at 30 % in bitcoin against its choice. The same limit bounds the swaps.
- **Something moves the money without moving a counter** (a module the owner enabled elsewhere). Mamoru enables none that can. HB-10 still holds.
- **A sandwich** on a buy: the minimum out, the price band on chain and the impact limit, as for every swap today.
- **cbBTC is a token issued by Coinbase**, not bitcoin on its own chain. If it stops being worth one bitcoin the engine does nothing
  (HB-06): the owner decides. The review says who issues it.
- **In a crash** `100% vault` waits behind the price gates and the daily limit. A Stop, which the owner signs, sells at once.

## Changes to spec 019

Applied to its text with the implementation of this spec.

- ST-01: a "token bucket" is the `hold` of this spec.
- ST-02: `70 / 30` needs an account with no money on another chain (HB-03), and choosing the strategy already in force is refused. After a Stop none is in force.
- ST-07: "any of them can lower it" means pools; for the held token a setting stops buys and never sells (HB-06).
- ST-08: `70 / 30` is finished as HB-19 says.
- ST-09: a buy that waited for room in the cap, for gas or for a price gate is a deposit or a choice of the owner, not a price move.

## Tasks

One PR each, in this order. None deploys, turns the flag on or changes a live account. All after otto/mamoru#617 T3.

1. **T1, policy** (HB-01 to HB-03): the field, v9 and its twin, sessions and limits. Accepts H-10.
2. **T2, decide** (HB-04 to HB-06, HB-09 to HB-12): the layer, the emptying and the hold step, with `due` as input. Accepts H-02, H-08
   and H-11 as decide tests.
3. **T3, operator** (HB-07 to HB-10, HB-13, HB-17 to HB-19): open, derive, count deposits, compare with the chain, report. Accepts H-03 to H-05, and
   H-13 but for its last sentence.
4. **T4, money out** (HB-14 to HB-16): withdrawal and Stop. Accepts H-06, H-09 and the withdrawal of H-13.
5. **T5, the way in** (HB-03), in one step with T7 of spec 019: the signed change to v9 and its check in the Worker. Accepts H-12, and S-05, S-08
   and S-12 of spec 019.
6. **T6, fork run** of the whole life of an account. Accepts H-01 and H-07. H-14 is an operator test.
7. **T7, app** (HB-18, HB-20 to HB-23): Positions, rate, result, History, report, Stats and the withdrawal review. Accepts H-15.

T1 to T7 are on beta, for the accounts of the team, before anyone else sees `70 / 30`.

## Owner decisions still open

1. **Withdrawals.** Recommended: from both sides, as HB-14. Taking the vault first is simpler to explain and sells nothing, but
   someone who takes out half of the account would be left with 60 % in bitcoin without having chosen it.
2. **Deposits.** Recommended: split 70 / 30 as they arrive, as HB-13, not to restore the mix. After a rise the share of bitcoin stays above 30 %.
3. **Emergencies.** Recommended: Mamoru never sells the bitcoin by itself, not even in a crash (HB-06). The owner always can: `100% vault`
   sells it in order, and a Stop at once.
