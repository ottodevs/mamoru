# 016: Failing operations back off per candidate, inside the choice; exits and releases are never held

- Ticket: otto/mamoru#569 (P1). Supersedes spec 015 part 3 and part 4 (HEA-B*, HEA-A*) and PR #575. Spec 015 parts 1
  and 2 (exact harvest accounting) shipped in #574 and are unchanged.
- Related: #401 (bundler rejection backoff, folded in here), #392 (provider discards never deduped), #278 (release),
  #427 (chain exit), #525 (wait codes in /ops), #277 (one page per busy slot).
- Status: r2, 7 Dec 2026. r2 answers the first merge-gate round on the implementation (section at the end).
- Delivery: PR A = observability only (OBK-O*, OBK-E*, OBK-V*): no change to what the engine chooses. PR B = the
  backoff inside the choice (OBK-K*, OBK-C*, OBK-S*, OBK-G*, OBK-R*, OBK-P*), stacked on A.

## Problem

When an operation the engine proposes keeps failing for the same reason, the engine proposes it again at every review,
forever, with no page and nothing visible in /ops. One harvest of a production account was simulated and discarded 157 times in six
days. The engine has one operation per review, so the choice of what to try matters as much as the retry itself.

PR #575 held a proposal after three identical simulation discards. In nine review rounds the reviewers found ten
blocking problems with it (table below). They share three causes:

1. **Every hold ran after the choice.** `decide` returned one proposal, and the engine held it afterwards: the premise
   dedupe (`engine.ts:1272`), the bundler backoff of #401 (`engine.ts:1271`), the stuck key. A held proposal held the
   whole review, so the candidates behind it starved. PR #575 moved some of the filter into `decide` for harvests, idle
   sales and entries. The target-weight allocator and the release planner still return one candidate before any filter
   runs.
2. **The key did not say why the operation was proposed.** A key of kind and pool (and position) cannot tell a routine
   sale of WMON from the sale a release of funds asks for. So a stuck routine sale blocked a return of funds to the
   home Safe.
3. **Failures were counted without a simulation.** The premise dedupe stops a repeated premise before it is simulated.
   PR #575 then counted such a repeat as one more refusal. As a result, an exit that failed once was never simulated
   again, and a re-armed harvest was held again on the old refusal.

## Research

| # | Source | Rule taken |
|---|---|---|
| 1 | AWS Builders' Library, "Timeouts, retries, and backoff with jitter" (https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) | Exponential backoff with a cap; retry in one layer only; do not retry a request the server refused as invalid; a stable per-item offset beats fresh randomness for scheduled work |
| 2 | Google SRE book, "Handling Overload" and "Addressing Cascading Failures" (https://sre.google/sre-book/handling-overload/, https://sre.google/sre-book/addressing-cascading-failures/) | Separate retriable from permanent errors; budget retries; an overloaded server says "don't retry" |
| 3 | M. Fowler, "CircuitBreaker" (https://martinfowler.com/bliki/CircuitBreaker.html); Azure Architecture Center, "Circuit Breaker pattern" (https://learn.microsoft.com/en-us/azure/architecture/patterns/circuit-breaker) | Closed, open, half-open. After the wait, one trial call; its failure restarts a longer wait, its success closes the breaker. One breaker per resource: a shared one blocks healthy resources. Count only the errors that mean the call itself fails. Alert when it opens |
| 4 | resilience4j CircuitBreaker (https://resilience4j.readme.io/docs/circuitbreaker); Polly circuit breaker (https://www.pollydocs.org/strategies/circuit-breaker.html) | Ignored exceptions count as neither success nor failure. A breaker moves to half-open only when a call is made: skipping the call on state alone means it never recovers |
| 5 | Amazon SQS dead-letter queues (https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html); Azure Service Bus dead-letter queues (https://learn.microsoft.com/en-us/azure/service-bus-messaging/service-bus-dead-letter-queues) | A message that keeps failing goes aside with its reason, so it never blocks the head of the queue |
| 6 | Mars Pathfinder, 1997 (https://www.cs.unc.edu/~anderson/teach/comp790/papers/mars_pathfinder_long_version.html) | Priority inversion: a low-priority holder of the one shared resource kept a high-priority task waiting until the watchdog reset the craft |
| 7 | Kubernetes scheduler queues and backoff (https://raw.githubusercontent.com/kubernetes/kubernetes/master/pkg/scheduler/backend/queue/scheduling_queue.go, backoff_queue.go; https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/) | The closest analog. A pod that fails goes to a backoff queue (initial × 2^(n−1), capped), the scheduler pops the next pod in the same cycle, and a relevant cluster event (QueueingHint) moves it back early; a periodic flush bounds the wait |
| 8 | client-go workqueue rate limiters (https://raw.githubusercontent.com/kubernetes/client-go/master/util/workqueue/default_rate_limiters.go) | Per-item exponential failure limiter; `Forget` on success resets the item |
| 9 | Stripe, idempotent requests (https://docs.stripe.com/api/idempotent_requests) | A key names the request, not its volatile values; too fine a key never matches a repeat, too coarse a key hides a different request |
| 10 | Prometheus Alertmanager (https://prometheus.io/docs/alerting/latest/configuration/); PagerDuty Events v2 de-duplication (https://docs.pagerduty.com/developer/send-alert-event) | One alert per dedupe key while it is open, a resolve when it closes, a new alert only after the resolve |
| 11 | Chainlink Automation (https://docs.chain.link/chainlink-automation), Gelato Automate, Beefy harvesters (https://docs.beefy.finance/ecosystem/products/vaults), Flashbots `eth_callBundle` (https://docs.flashbots.net/flashbots-auction/advanced/rpc-endpoint) | Simulate before sending. A failed simulation costs nothing on chain, so the cost of retrying it is calls and silence. Keepers check `canExec`/`checkUpkeep` per task, so one failing task never holds the others |

Not verified from primary pages: Gelato's current auto-cancel rule, Chainlink's exact behaviour when `performUpkeep`
fails its simulation, and whether Beefy's bot skips failing vaults. None of the design depends on them.

What the design takes from each:
- **Per-key backoff inside selection:** Kubernetes [7], dead letters [5], one breaker per resource [3].
- **Never hold safety work:** priority inversion [6].
- **A probe always runs the real call:** half-open state [3][4].
- **Early re-arm on a relevant state change:** QueueingHint [7].
- **Keys without volatile fields:** idempotency keys [9].
- **One page per episode, with a resolve:** [10].
- **Transport errors are neither success nor failure:** [2][4].

## Engine map (main at af860841)

One review: `Engine.review` observes (`engine.ts:~1100-1260`). `decideAndRun` (`engine.ts:1258`) then:
1. calls `decide`;
2. holds after the choice (`:1270-1274`);
3. runs one op (`run`, `:1377-1460`);
4. settles it later (`settlePending`, `:1697`).

`decide` (`packages/decide/src/index.ts:97`) collects candidates from each source, then picks one in a fixed order.

| Source (origin) | Kinds | Where it is produced | Where it is chosen |
|---|---|---|---|
| depeg exit | reduce, enter_swap | `guard/depeg.ts:48`, called `index.ts:294` | first, before anything (`:353`, `:358`, `:361`) |
| release (home Safe asked for funds back) | bridge_out, enter_swap, reduce | `release/index.ts:16-48`: free savings, then each pool's sale, then each position's reduce, then what is free | exclusive mode (`index.ts:348-354`) |
| chain exit | reduce, enter_swap | `guard/chain-exit.ts:22-60`: each position, then each pool's sale | exclusive mode (`index.ts:350-359`) |
| re-range | rerange | `rerange/index.ts:110`, one per out-of-range position (`index.ts:173-176`) | `reranges[0]` (`:361`) |
| merge | rerange | `rerange/index.ts:176` (`index.ts:299`) | pushed to `reranges` |
| harvest | harvest | `harvest/index.ts:31`, one per managed position (`index.ts:177-179`) | `harvests[0]` (`:361`) |
| harvest sale | enter_swap | `harvest/index.ts:110` (`index.ts:309`) | `sold` |
| savings sweep | vault_deposit | `savings/index.ts:68` (`index.ts:313`) | `swept` |
| drain (bucket above its band) | reduce, vault_redeem | `rerange/index.ts:251`, first bucket over its band (`index.ts:317`) | `reduce.proposal` |
| idle sale | enter_swap | `rerange/index.ts:374`, first bucket with idle volatile, `keep` skips pools (`index.ts:325-345`) | `idle` |
| entry (target weights) | enter_swap, enter_mint, increase_liquidity, vault_deposit, bridge_out | `allocate/index.ts:279-450`: buckets by deficit, the first that can act wins; excess sale; remote bridge; vault sweep | `entries[0]` |
| entry (fixed weights) | enter_swap, enter_mint | `index.ts:228-272` | `entries[0]` |
| displaced entry | any entry | `index.ts:385` when a bridge cannot go | instead of the bridge |

Holds after the choice in the engine:
- **Premise dedupe** (`repeatsDiscard`, `engine.ts:157`): a proposal whose premise hash equals the last discarded op's
  is not run.
- **Bundler backoff** (#401, `engine.ts:411`, `:1271`, `:1724-1730`): kind+pool held 10 min doubling to 6 h after a
  rejection.
- **Spend gate and relayer** (`heldBy`, `engine.ts:168`): these are not per candidate. They are out of scope.

Outcomes:
- **Discarded** (never sent): `run` at `engine.ts:1381-1440`, with the codes in OBK-O2.
- **Failed** (sent, not included or reverted): `settlePending` and the receipt path.
- **Confirmed**: `engine.ts:1530`.

Owner-signed operations (stop, withdraw, renewals) do not go through the engine's choice. The operator's arm path runs
them: 20 tries, then parked and retried every 30 min, with a page (`operator.ts:261-273`, `:7141`). This spec does
not change that path. The owner-requested operation that does go through the engine is the release.

## Decisions

### (a) Safety work is never held

The safety origins are depeg exit, chain exit, release, re-range, merge and drain. The kinds that take money out of a
position or a vault (reduce, rerange, vault_redeem) come only from these origins, plus the release's and the chain
exit's own sales and bridge.

- **Schedule.** A failing safety candidate is retried at the next review for its first two failures in a row. Then the
  wait is 5, 10 min, capped at 15 min (OBK-S2): a try runs inside a review, so two tries are at most 15 min plus one
  review period apart, 30 min at the live period.
- **Always a fresh simulation.** It never reaches a state where it is not simulated again.
- **Paging.** It pages at its second counted failure (OBK-E2).
- **Never blocks anything.** While it waits out its short backoff, the choice moves to the next candidate (OBK-G).

Why not "simulate every review": the engine has one op per review. A safety op that fails deterministically and is
tried at every review takes every review, so the harvests and entries behind it never run. That is the starvation the
reviews found, with a higher priority. A 30-minute ceiling keeps an exit at most two reviews (15-min period) from its
next try. Reviews can also follow each other within seconds (follow-ups, the event gate): the ceiling stops a failing
exit from being simulated every few seconds.

### (b) Routine work backs off, with a probe that always simulates

The routine origins are harvest, harvest sale, savings sweep, idle sale and entry (including vault deposits and bridges
out to a remote bucket).

- **Schedule.** After each counted failure the wait is 10, 20, 40, 80, 160 min, capped at 6 h (OBK-S1). The 10-minute
  base is #401's.
- **No hard hold.** When the wait is over, the candidate is offered to the choice again like any other. If chosen, it
  is prepared and simulated against the current state: that is the half-open probe. A probe's failure doubles the next
  wait (up to the cap). A success ends the episode.
- **The cap is the periodic probe.** A routine key is never more than 6 h from its next simulation while the planner
  keeps proposing it.

### (c) Fairness: the backoff is applied while candidates are collected

`decide` takes the set of keys that are waiting (`blocked`) as input.

- **Every source checks its candidate's key before offering it.** A blocked candidate is stepped over and the source
  offers its next one: the next position's harvest, the next bucket in the allocation order, the next step of a
  release.
- **The choice order is unchanged.** The engine holds nothing after the choice.
- **`decide` stays pure:** the same observation, policy and blocked set give the same decision.
- **When every candidate is blocked,** the review holds with `REVIEW_BACKOFF`. In an exclusive mode (release, chain
  exit), the mode's candidates are the only ones: nothing outside the mode runs, by design. The mode's earliest backoff
  ends within 30 min.

### (d) Re-arm on a change of state, plus the time probe

A key waiting out its backoff is due at once when its fingerprint changes (OBK-R1):
- the policy (every setting: a retune);
- the positions on its pool (tokenId, ticks, liquidity);
- the sessions of its grant (permission id, active, expiry);
- for a release, the release asked.

Fees, prices, balances and block numbers are left out, because they move every review. A re-arm makes the key due; it
does not erase the failures: the next failure goes on doubling from where it was (Kubernetes keeps the count of a
re-queued pod). A new engine process re-arms every key (a deploy is how a fix arrives).

No failure is ever counted without an op of that key having been prepared and simulated (or sent) in that review
(OBK-O1). This is what makes a re-armed key's next state depend on a fresh simulation.

### (e) Observability

- Each discarded op is kept as `discarded` with its code. Identical discards in a row fold into one row with a count.
- `/metrics` lists each account's keys in backoff: key, class, count, code, since, next try.
- The wait code is `REVIEW_BACKOFF` when the review held only because of backoff.
- One page per episode, one resolve line when a paged episode ends.
- **Episode boundaries.** An episode opens at a key's first counted failure. It closes on:
  - a success of that key;
  - the key's position no longer being held;
  - a day in which the key was due and never tried.
- A different failure code, a gas wait or a re-arm in the middle does not close it.

### (f) Split

PR A ships the observability without changing any choice. It adds:
- the stored `discarded` rows;
- the per-key registry in observe mode: it counts outcomes, opens and closes episodes, and pages;
- the `/metrics` field and the alert lines.

The premise dedupe and #401's backoff stay as they are in A. A alone would have paged that harvest within
30 minutes of the first discard. PR B makes the registry decide what is offered, removes both post-choice holds, and
persists the registry.

## Requirements

### Keys and classes

- **OBK-K1. Candidate key.** `origin|kind|subject`. Subject:
  - harvest, re-range, merge, reduce, increase: pool and tokenId;
  - enter_swap: pool and `tokenIn>tokenOut`;
  - enter_mint: pool;
  - vault ops: vault;
  - bridge_out: chain id and remote pool.

  No amount, fee, liquidity size, price or block is part of it. `decide` reports the chosen proposal's key and origin
  beside the decision (`candidateKey`, `origin`), outside the hashed body.
- **OBK-K2. Origins.** `depeg-exit`, `release`, `chain-exit`, `rerange`, `merge`, `drain` (safety); `harvest`,
  `harvest-sale`, `sweep`, `idle-sale`, `entry` (routine). Each source in the engine map names its own origin. A
  proposal no source names is a bug: `decide` throws in tests.
- **OBK-C1. Class by origin, never by kind.** The release's sale and the idle sale have the same kind and pool, but
  their keys and classes differ (finding R9-2).

### Schedule

- **OBK-S1. Routine.** Wait after the n-th counted failure in an episode:
  `min(10 min × 2^(n−1), 6 h)`. `EHG_COLLECT_DIVERGENCE` jumps to the cap at once (spec 015 HEA-R3: it halts that
  harvest).
- **OBK-S2. Safety.** Wait after the n-th counted failure: 0 for n ≤ 2, then `min(5 min × 2^(n−3), 15 min)`.
- **OBK-S3. Clock.** The observation's block timestamp. `blocked` = the keys whose `nextAt > now`. No jitter: a probe
  only runs inside the account's own review, whose timer already spreads the accounts.

### Choice

- **OBK-G1. Every source.** Each row of the engine map checks `blocked` for each candidate it would offer and steps
  over a blocked one:
  - the harvests and re-ranges per position;
  - the merge;
  - the harvest sale;
  - the sweep;
  - drain over its buckets (`reduceOf`);
  - the idle sale over its pools (its `keep` set);
  - the allocation over its bucket order, the excess sale, the remote bridge and the vault sweep (in both of its
    runs: with and without the cap);
  - the fixed-weight entries;
  - the displaced entry;
  - the release over its steps;
  - the chain exit over its positions and sales;
  - the depeg exit.
- **OBK-G2. Guards read what is offered.** Every "only when nothing before it acts" condition in `decide`
  (`exit || reranges.length || harvests.length || sold || swept || reduce`) reads the candidates after the backoff, so
  a blocked one never keeps the ones behind it from being looked at (finding R4-1, R7).
- **OBK-G3. All blocked.** The hold reason is `REVIEW_BACKOFF`. In release mode, `releaseOf` returns
  `REVIEW_BACKOFF` with no proposal when every step it could take is blocked. It never returns a step of another
  mode.
- **OBK-G4. No hold after the choice.** The premise dedupe (`repeatsDiscard`) and the #401 backoff (`backoff`,
  `rejections`) are removed. Their cases are counted outcomes (OBK-O2). `heldBy` keeps the relayer check and the
  spend gate, which are not per candidate.

### Re-arm

- **OBK-R1. Fingerprint.** For each key in the registry, the hash of:
  - the whole policy, canonical JSON;
  - the account's positions on the key's pool (tokenId, ticks, liquidity, sorted);
  - the sessions of the key's grant (permission id, active, validUntil);
  - for a release key, the release (chain, amount).

  It is computed at the start of each review. A different fingerprint sets `nextAt = now` and keeps the count.
- **OBK-R2. New process.** Every seeded key starts due (`nextAt = now`), with its count, episode and paged flag kept
  (OBK-P1).
- **OBK-R3. Subject gone.** A key whose tokenId is no longer among the observed positions is dropped. Its episode
  closes.

### Outcomes

- **OBK-O1. Only real attempts count.** The registry is updated from an op's terminal state only:
  - `discarded` or `failed` → a failure, classified as below;
  - `confirmed` → success.

  The op carries the key of the decision that opened it (`OpRecord.backoffKey`). An op is counted once (by opId).
  Ops opened by an older process have no key and are not counted.
- **OBK-O2. Codes.**

  | Class | Codes | Effect |
  |---|---|---|
  | transport | `OBS_RPC_UNAVAILABLE`, `OBS_BLOCK_INCONSISTENT`, `EHG_OBSERVATION_STALE`, `EHG_OBSERVATION_REORGED`, `RECON_NONCE_CONSUMED_BY_OTHER`, `BRIDGE_JOURNAL_UNAVAILABLE`; a mint freed for a re-quote (#564) is not counted either | Neither success nor failure: nothing changes; the key is due at the next review if it was due |
  | wait | `OP_NONCE_MOVED`, `GAS_PRICE_OVER_CAP`, `SESSION_*`, `INVENTORY_FULL`, `EHG_PRICE_DIVERGENCE`, `EHG_SWAP_IMPACT_OVER_LIMIT`, `EHG_TWAP_UNAVAILABLE`, `EHG_SIM_UNAVAILABLE`, `OP_DECISION_STALE`, `POLICY_PAUSED` | Counted for the schedule; pages only by age (OBK-E2) |
  | divergence | `EHG_COLLECT_DIVERGENCE` | Counted; pages at once; routine wait jumps to the cap |
  | verdict | every other code, unknown codes included: `EHG_SIM_REVERT`, `EHG_SIM_DELTA_MISMATCH`, `AA_GAS_MARGIN_EXCEEDED`, `POLICY_DENIED_*`, `POLICY_NOT_ADMITTED`, `POLICY_PRICE_BAND`, `RECON_UNINCLUDABLE`, `EXEC_INNER_REVERT`, `CHAIN_REVERTED_EXECUTION`, … | Counted; pages at the class threshold |

### Episodes and alerts

- **OBK-E1. Episode.** It opens at the first counted failure of a key that has none open. It closes on:
  - a success of the key;
  - OBK-R3;
  - the key being due and not attempted for 24 h ("quiet").

  Nothing else closes it.
- **OBK-E2. Page, once per episode.**
  - Routine: at the third counted verdict failure, or at once on a divergence, or when the episode is 24 h old.
  - Safety: at the second counted verdict failure, or when the episode is 2 h old.

  The page is one `[alert]` line on the operator's alert path, forwarded to Mattermost. No new secret or channel. It
  carries the account (8 chars), chain, key, class, count, since, last code and detail, and when the next try is.
- **OBK-E3. Resolve.** A paged episode that closes logs one `[alert]` line: `recovered` (success) or `cleared`
  (subject gone, quiet). An episode that never paged closes silently.
- **OBK-E4. Restart.** The paged flag survives a restart (OBK-P1), so a deploy does not page an open episode again.

### Visibility

- **OBK-V1. Stored discards.** The operator maps the engine's `discarded` to a stored `discarded` state (today it
  stays `proposed`), with its code and detail. A discard identical to the row before it (same kind, step, pool and
  code) folds into that row's `count`. `discarded` is never in flight, never in the owner's history, and is listed in
  `/ops` `opsRecent`.
- **OBK-V2. /metrics.** `EngineHealthSnapshot.backoff`: one entry per key in the registry with an open episode:
  `{ key, cls, count, code, since, nextAt, paged, detail }` (detail redacted to one line).
  - `simDiscardsLastHour` counts discards per account.
  - The app's metrics pull keeps `backoff` field by field (each field type-checked), so it reaches the D1 payload that
    the /ops console reads.
  - The console's own display is in its own repository.
- **OBK-V3. Wait code.** `REVIEW_BACKOFF` when the decision's reason is `REVIEW_BACKOFF`. When a review acts on
  another candidate, the wait code is cleared as today: the backoff list in `backoff` stays visible (finding R1-3,
  R2-2: the list is the registry's live state, not a side effect of the last decision).

### Persistence

- **OBK-P1.** The engine hands its registry to the operator after each review that changed it (`onBackoff`), and the
  operator stores it on the account (`accounts.json`).
  - At start, the engine is seeded from it (`backoffSeed`), with every key due (OBK-R2).
  - Entries whose episode closed are not stored.
  - A store write error never breaks a review.

## Review findings, each prevented

| Finding | Scenario | What prevents it | Test |
|---|---|---|---|
| R1-1 exit of another position held | Reduce of position 7 fails three times; reduce of position 8 in the same pool is proposed | Keys carry the tokenId (OBK-K1); a reduce is safety and never held (OBK-S2, OBK-G) | T-G3 |
| R1-2 retune does not re-arm | A harvest is backing off; the owner's policy settings change under the same policy id | The fingerprint hashes the whole policy (OBK-R1) | T-R1 |
| R1-3 /ops loses the wait | A key is in backoff; the next review acts on another candidate | `/metrics.backoff` is the registry's state, independent of the last decision (OBK-V2/V3) | T-V2 |
| R2-1 an exit pages every review | A re-range fails at every try | One page per episode (OBK-E2), the episode spans the whole run of failures (OBK-E1) | T-E1 |
| R2-2 stale entries keep /ops stuck | The stuck position is burned | Subject gone drops the key and closes the episode (OBK-R3, OBK-E3) | T-R3 |
| R4-1 a stuck proposal starves healthy positions | Harvest of position 7 backs off; position 8's harvest is due | The harvest list is filtered at collection (OBK-G1); position 8 is chosen in the same review | T-G1, T-SIM |
| R4-2 a new failure streak goes unpaged | Three reverts, a gas wait, three more reverts | No streak reset: the gas wait is a counted wait inside the same episode, which paged at its second (safety) or third (routine) verdict and stays open until a success (OBK-E1) | T-E2 |
| R7 an unchanged premise strands both harvests and the page | Quiet pool, harvest of 7 discarded, premise unchanged | No premise dedupe (OBK-G4). Harvest 7 is simulated, then waits its backoff, and harvest 8 is chosen meanwhile. Every try counts, so the third pages | T-G1, T-E1 |
| R9-1 an exit stops after one simulation | Reduce discarded once with `EHG_SIM_REVERT`, premise unchanged | No premise dedupe; a safety key is retried at the next review for its first two failures, then within 15 min plus one review period (OBK-S2) | T-S2, T-SIM I1 |
| R9-2 a stuck routine sale blocks a release | Routine WMON sale backing off; the home Safe asks for USDC back | The release's sale has its own key (origin `release`) and class; if it fails too, the release steps to the next pool, then to a position's reduce, then to bridging what is free (OBK-K2, OBK-C1, OBK-G3) | T-G2, T-SIM I2 |
| R9-3 a re-armed harvest is held again without a simulation | Another position's liquidity changes; the harvest's premise does not | A re-arm makes the key due and offered; it is counted again only after an op of it ran (OBK-O1, OBK-R1) | T-O1, T-R2 |
| R9-4 a stuck allocation starves other buckets | Empty Base account; the Stable vault deposit backs off | The allocator checks each bucket's candidate in its order and steps to the next bucket (OBK-G1); WETH and cbBTC entries are offered | T-G4, T-REPLAY |

## Invariants

- **I1 (exits move).** For every safety key K that the choice would take if K were not blocked, K is simulated again
  within 15 min plus one review period (30 min at the live 15-min period) of its last try. Any review held by the slot, a pause or the relayer is
  excluded.
- **I2 (releases move or page).** While a release is open, each review either tries one release step that is not
  blocked, or holds `REVIEW_BACKOFF` because every release step is blocked. A release step that fails twice in a row
  has paged.
- **I3 (no starvation).** In every review, the chosen candidate is the first candidate in `decide`'s order among those
  whose key is not blocked. No blocked key ever takes a review.
- **I4 (one page per episode).**
  - Every episode pages at most once.
  - An episode that reaches its threshold pages exactly once.
  - A resolve is logged exactly when a paged episode closes.
- **I5 (no count without a try).** A key's count only grows on the terminal state of an op of that key, once per op.
- **I6 (probe ceiling).** A routine key that keeps being proposed is simulated at least every 6 h. A safety key is
  simulated at least every 30 min.
- **I7 (purity).** `decide(obs, policy, blocked)` is deterministic. With an empty `blocked`, the decision (body and
  hashes) is byte-identical to today's.

## Tests

### Unit, registry (`packages/scenarios/driver/op-backoff.test.ts`, PR A)

- **T-S1.** The routine schedule is 10, 20, 40, 80, 160, 320, 360 min. A divergence goes to 360 min at once.
- **T-S2.** The safety schedule is 0, 0, 5, 10, 15, 15 min.
- **T-O1.** Transport codes change nothing. A wait code counts but does not page before its age. A verdict counts.
  The same opId noted twice counts once.
- **T-E1.** A routine key pages at the third verdict and never again in the episode. A safety key pages at the
  second.
- **T-E2.** The sequence revert, revert, revert, gas wait, revert, revert, revert pages once.
- **T-E3.** Success after a page logs `recovered`. Success with no page is silent. A quiet day closes the episode. A
  new failure after the close opens a new episode, which pages again at its threshold.
- **T-R1.** A changed policy setting makes a blocked key due and keeps its count. So does a changed position on its
  pool and a renewed session.
- **T-R2.** A re-armed key is not counted until an op of it ends.
- **T-R3.** Its position gone, the key is dropped and a paged episode logs `cleared`.
- **T-P1 (property, seeded PRNG, 2,000 sequences of 200 events each).** Random keys of both classes, random outcomes
  (each code class), random re-arms and random gaps. Asserts:
  - I4 and I5;
  - `nextAt − lastTry ≤ 15 min` for safety and `≤ 6 h` for routine (I6);
  - a transport outcome never changes count or `nextAt`.

### Unit, choice (`packages/decide/src/backoff.test.ts`, PR B)

- **T-G1.** Two harvestable positions. Blocking the first offers the second. Blocking both falls through to the next
  source.
- **T-G2.** A release on a Safe holding WMON and a position, with `idle-sale|…|WMON>USDC` blocked:
  - the release's sale is offered;
  - with the release sale blocked, the reduce is offered;
  - with every step blocked, `REVIEW_BACKOFF`, and never an entry.
- **T-G3.** A blocked reduce of position 7 leaves position 8's reduce offered.
- **T-G4.** A target-weight account with only free USDC and the vault deposit blocked: the next bucket's entry is
  offered, in both the open and the capped run.
- **T-G5.** A chain exit, and a depeg exit, each step over a blocked step.
- **T-G6.** With an empty `blocked`, the decisions of every existing `decide` test are unchanged (I7). The existing
  suites run unchanged.
- **T-G7 (exhaustive per fixture).** For each rich fixture, every subset of the candidate keys the fixture can
  produce: the chosen key is not in the subset, and it equals the first key of the unblocked chain (I3).

### Simulation (`packages/scenarios/driver/backoff-sim.test.ts`, PR B)

- **T-SIM.** `decide` plus the registry in a loop: 7 days of reviews every 15 min (and bursts of follow-ups 10 s
  apart).
  - Observations: fixtures with a release, a chain exit, harvests, drains, idle volatile and free USDC.
  - A seeded oracle gives each key a behaviour: always fails (verdict, wait or divergence), fails k times then
    succeeds, flaky (transport or revert), or succeeds. The observation does not change on a success, so every
    candidate stays wanted for the whole week: the hardest case for starvation, since a healthy key above another
    takes every review it is offered.
  - Asserts I1, I2, I3, I4 and I6 on every review, over 30 seeds per fixture in CI (`BACKOFF_SIM_SEEDS` for longer runs by hand).

### Real states (`packages/scenarios/driver/backoff-replay.ts`, PR B, run by hand; results in `results/`)

- **T-REPLAY.** Run over the live replay logs (`replay.log` of the Base and Monad operators, real accounts' observation
  and policy at each review). For each line:
  - The candidate chain: decide, block its key, decide again, until a hold. Assert that no key repeats, that the
    chain never leaves an exclusive mode, and that it ends in a hold.
  - With an empty `blocked`, the decision equals the logged one (I7 on real data).
  - Counts per origin and class, and the chain length distribution, go in the results file.

### Fork (PR B)

- **T-FORK.** The engine cannot run a real account's Safe on a fork without that account's session key, and a forced
  failure would need a test hook in the simulation path. The work is covered from both sides instead:
  - T-REPLAY runs `decide` with the backoff on the real accounts' observed states (results:
    [`results/replay-2026-12-07.md`](results/replay-2026-12-07.md)).
  - The operator's e2e smoke set (`cd apps/mamoru-operator && bun run e2e:smoke --policy`) runs the engine end to end
    on anvil Base forks with lab accounts: observe, decide, simulate, send, settle and the bundler rejection path of
    e2e-v5.

## Delivery

- **PR A (observability, no change of choice).**
  - `packages/scenarios/driver/op-backoff.ts` (registry, pure) and its tests.
  - The engine notes outcomes, with origin and key from the decision.
  - The operator: stored `discarded` rows, `/metrics.backoff`, pages and resolves.
  - The app's metrics parser: the `backoff` field.
  - `decide`: only the `candidateKey`/`origin` report beside the decision.
  - The premise dedupe and #401's backoff unchanged.
- **PR B (choice).**
  - `decide` and its sources take `blocked` (OBK-G).
  - `REVIEW_BACKOFF`.
  - The engine passes `blocked`, removes the post-choice holds, and persists and seeds the registry.
  - The simulation test, the replay script and its results.

## Deploy

Operator only for both:
- No D1 migration.
- No secret.
- The app Worker change in A is the metrics parser (additive field).
- One operator redeploy per PR, or one after both.

## Open questions for the owner

1. **Schedules.** Routine 10 min doubling to 6 h; safety at once twice, then 5 min doubling to 15 min. Accept?
2. **Safety pages.** Safety pages at the second failure in a row. Is that early enough for an exit, or too noisy?
3. **Wait codes.** Wait codes (gas over cap, session missing, price divergence) page only by age: 24 h routine, 2 h
   safety. Accept?

## r2: first merge-gate round on the implementation

| # | Finding | Decision and fix | Test |
|---|---|---|---|
| 1 | A depeg exit can be offered during a release or chain exit; a release of dust with nothing free lets normal work run | Both are existing rules, kept: the depeg exit is itself a safety exit and outranks every mode (#278, #427); a release whose missing amount is under one op's worth, with nothing free, is no release in effect. I2 reads: a release tries a release step or a depeg exit, or holds `REVIEW_BACKOFF`. The replay checker now reads the mode from the observation, not from the first decision | T-REPLAY |
| 2 | A blocked mint kept its pool's idle token from the idle sale; a live vault in backoff could hand the choice to a vault with no session | An entry waiting out its backoff keeps nothing for itself (`pendingMint` only for an admitted candidate). A vault with a live session that waits never hands the choice to one without a session: the bucket says `REVIEW_BACKOFF` and the next bucket is looked at (deposit and sweep) | T-G4, T-G7, T-SIM |
| 3 | A blocked entry could veto a vault redeem through `redeemReturns`, unrecorded, so a replay decided otherwise | `redeemReturns` asks the allocation without the backoff: what freed savings are for does not depend on which entry waits now. The replay line keeps the keys a review stepped over (`blocked` = `Decision.skipped`), and deciding with exactly those gives the same decision | backoff.test "replay" |
| 4 | A 30-min cap let two tries of an exit be 45 min apart at the 15-min period | The safety cap is 15 min; I1 is cap plus one review period. The simulation checks the time between real tries of the top safety candidate | T-S2, T-SIM |
| 5 | A failure settling after a renewal or position change was stamped with the new state, consuming the re-arm | Each op carries the fingerprint of the observation it was decided on; its failure is stamped with that one, so a change made while it was pending re-arms the key | engine bookkeeping |
| 6 | Discards before the simulation count; a counted unincludable op included later never resolved | A try is an op opened from a decision and run through the engine's pipeline against the current state. A discard before the simulation (a missing session, gas over cap, a moved nonce) is that pipeline's own verdict and counts; the wait codes among them page only by age. A failure whose op is included later (#140) closes the episode as recovered; a mint freed for a re-quote (#564) is not counted | op-backoff "late inclusion", engine "#564" |
| 7 | A seeded episode could close as quiet before the new process tried it; transport-ending tries did not keep it alive | Quiet is counted from the latest of the end of the wait, the last try and the start of this process; a try ending in a transport fault is a try | op-backoff "seeded", "transport" |
| 8 | A page could be stored as sent while the review threw before the operator read it | The operator drains pages and counts discards on the error path too (`takeDiscards`, `takeBackoffEvents`) | — |
| 9 | A failed store of the registry was never retried | The engine marks a hand-over done only when it returned; the operator restores the old value when its save fails | — |
| 10 | The hold reason hid a blocked depeg exit, and reported a blocked drain under its cost floor | A blocked depeg exit holds `REVIEW_BACKOFF`. The drain asks about a reduce only after its floor and with liquidity to take, so a reduce that would not be proposed is never reported as waiting | backoff.test, T-G7 |

Byte identity with the code before this change, on real data: T-REPLAY decides each logged review again with what it
stepped over. 3,790 Base and 3,073 Monad reviews give the premise hash the live operator logged, every one.

## r3: second merge-gate round

| Finding | Fix | Test |
|---|---|---|
| The replay checker read the release mode from the first decision (a depeg exit first hid it) | The mode is read from the observation: `releaseOf` (now exported) says whether a release is in effect, so a dust release with nothing free is not one | T-REPLAY |
| The replay checker passed with decisions that differ from the logged ones | It fails on any premise that differs, unless `--allow-drift` says the build is known to differ | T-REPLAY |
| A safety op that settled at a later review waited from that review, not from its try | Each op carries its try time (the decision's block time); the next wait runs from it, so a late-settled failure is due at once when its wait has passed | op-backoff "later review" |
| A page decided but not yet sent could be stored as sent and lost on a restart | A page is stored as sent only after the operator took it (`persistable`, `persistBackoff` right after the alert lines); a seed with an unsent page past its threshold pages at start (a repeat is preferred to a loss) | op-backoff "stored as sent" |
| A blocked first position whose cut was nothing stopped the pool's scan | A waiting position is as if absent (`waits`, asked without noting it); the first position that does not wait is the one the rule looks at, as before | backoff.test "drain" |
| A late inclusion of an old op could resolve a newer episode of the same key | A failed op remembers the episode it failed in; only that episode is resolved | op-backoff "late inclusion" |
| A discard could be counted twice in `discardsLastHour` | Counted once per op | engine bookkeeping |
| Kept by design: a bucket over its band whose excess is under the op cost stops the drain with `DECIDE_HARVEST_BELOW_COST`, blocked or not | That is the rule without any backoff (I7). A blocked candidate never changes it: the same review without the backoff would stop there too | — |

## r4: third merge-gate round

| Finding | Fix | Test |
|---|---|---|
| P0: with waits at or under one review period, a failing safety candidate was due at every review and took every review from everything behind it, other exits included | Fairness by yield: after each counted failure a key yields once. The engine asks the choice first without the keys that wait and those that owe a yield (`chooseWithBackoff`); when that offers a candidate that is not failing, it goes and the yields are paid. Only when nothing else can act is a yielding key offered. A failing key never takes two reviews in a row from a healthy one; with k keys failing at once, each is tried again within its time wait plus k + 2 reviews, and a healthy one runs at least every k + 1 | op-backoff "P0" at 15 and 5 min; T-SIM at both periods |
| P1: the sweep paged dormant episodes by age (one failure, never tried again) | No page in the sweep. An old episode pages by age only when it fails again; a dormant one closes as quiet | op-backoff "dormant"; T-SIM (every page is on a try) |
| P1-1: a candidate held by decide's own gate (a session missing, a price divergence) was never counted and never stepped over; in release mode the same step was chosen forever | `decide` reports the held candidate beside the decision (`gated`: key, origin, code). The engine counts it as a try that did not pass (its code's class), so it waits its backoff and the next candidate, or the release's next step, is offered. Account-level gate codes (`ACCT_*`) are not counted: they hold every candidate alike | backoff.test "gate holds" |

I1 restated: a safety candidate is tried again within its time wait (at most 15 min) plus k + 2 reviews, k being the other candidates failing at the same time: 30 to 45 min at the 15-min period with one, 25 min at the 5-min period. Byte identity (I7) is unchanged: 3,790 Base and 3,073 Monad logged reviews decide the same.

## r5: fourth gate round

The yield of r4 did not hold: when every candidate was failing or yielding it fell back to the plain order (the top
failing key every review), it dropped a gated answer, and it settled yields before the op's outcome. r5 replaces it with
turns, in `chooseWithBackoff` (`packages/scenarios/driver/op-backoff.ts`):

- **No clock wait for safety keys.** A failing safety key is always due. Its turn comes 25 min after its last try
  (`SAFETY_RETRY_S`). Routine keys keep their clock (10 min doubling to 6 h).
- **Failing keys and other work alternate.** Right after a review that went to a failing key, the next review goes to
  work that is not failing, whenever there is some. A failing key never takes two reviews in a row from other work, at
  any review period.
- **On a failing turn,** the failing key whose turn has come and that was tried least recently goes first. With only
  failing keys, they are tried least recently tried first: none starved; with k of them, each is tried at least every
  k reviews.
- **A candidate held by decide's own gate** (`gated`) counts as an answer like a proposal: it is returned, and the
  engine counts it.
- **Account-level codes** (`ACCT_*`) are never a verdict on a candidate.

I1 (r5): a failing safety candidate is tried again within 25 min plus two reviews per failing key. At the 15-min period
with one failing exit and other work, that is every other review: 30 min. Healthy work runs at least every other review
while it exists.

Tests: op-backoff "P0" (one failing exit and a healthy candidate, at 15 and 5 min); "two failing exits and a healthy
one"; "only failing safety keys, least recently tried first"; "a gated answer is returned". T-SIM at both periods checks
that no failing key takes two reviews in a row from healthy work, that the healthy work chosen is the first in the order,
that a key waiting on its clock is never chosen, and the I1 gap.

