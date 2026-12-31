# RPC providers

Which process reads which chain through which provider, and how the secrets are set. No key or URL with a
token is ever written in this repository, in a ticket or in a log.

| Process | Chain | Variable | Order |
|---|---|---|---|
| Operator | Base (8453) | `RPC_URL`, `MAMORU_RPC_FALLBACKS`, `MAMORU_RPC_TRUSTED` in the operator env file | Infura, then dRPC and Alchemy, then public nodes (never for decision reads) |
| App Worker (`mamoru-app`, `mamoru-app-beta`) | Ethereum (1), read-only, wrong-network notice | secret `ETHEREUM_RPC_URLS` | Alchemy, then QuickNode |

## Operator: quotas, budgets and the read spread

Set in the operator env file, read at boot. Labels are host-free: the provider's registrable domain
(`alchemy.com`, `quiknode.pro`), with `#1`, `#2` when one proxy has several keys of it (two accounts of one provider are extra capacity, otto/mamoru#601). `#n` follows the order of the URLs in the env, upstream first, then `MAMORU_RPC_TRUSTED`; the proxy's labels and the trusted list's labels use the same numbering, so a budget, weight or quota for `alchemy.com#2` is always the same account. Reordering the URLs moves a label to another endpoint but no count (counts follow the endpoint). Quota state, weights and metrics are per label, so one spent account leaves its sibling serving. `MAMORU_RPC_TRUSTED` accepts several different URLs of one provider (an exact duplicate, however spelled, is refused) but independence is counted by provider domain: it needs at least two distinct domains, and an owner-signature proof, a log witness and an anchor each need two distinct provider domains, never two keys or two subdomains of one provider.

| Variable | Default | What it does |
|---|---|---|
| `MAMORU_RPC_WEIGHTS` | 1 each | `quiknode.pro=3,alchemy.com=1`: the share of pinned reads (and heads) each trusted provider starts, by label or domain. 0 keeps a provider out of the spread; it stays a fallback. |
| `MAMORU_RPC_MONTHLY_BUDGET` | `alchemy.com=30000000,quiknode.pro=80000000` | Units per quota cycle: Alchemy CU, QuickNode credits, requests for any other. Usage is counted and kept per endpoint (a stable id from its normalised URL, never the URL), so reordering URLs or adding and removing caps never moves or loses a count. A key by domain (`alchemy.com=30000000`) is a cap on the sum of every endpoint of that domain. A key by label (`alchemy.com#2=30000000`) is a cap on that one endpoint (the label resolves to its endpoint at boot; `#n` follows the URL order); `alchemy.com#2=0` leaves it without a cap of its own. Both may apply; the tighter one steers the read spread, and the endpoints of a domain together never draw more than its cap has left. Past 64 endpoints in use the rest are counted under their domain (logged once), never dropped. Every label-capped endpoint of a domain is charged that domain's whole overflow, used or not, and alerted on it: past 64 endpoints, a label-capped endpoint in a domain whose overflow is at or above its cap reads as exhausted until that domain's cycle rolls (it fails closed). The default cap of a domain gives way when the env names labels of that domain. A count an earlier version kept under the bare domain counts, until its cycle ends, as usage of the domain cap and as the starting usage of every label cap of that domain. Merged over the defaults; 0 on a domain turns it off. |
| `MAMORU_RECOVERY_WATCH_MS` | 300000 (5 min) | How often the read-only recovery watch reads every served Safe (otto/mamoru#512): whole milliseconds, 60000 to 3600000. Anything else refuses the boot. About 720 `eth_call` an hour at the default. While a request waits, one `eth_blockNumber` a pass; when it is gone, one `eth_getLogs` of its module for each 1,000 blocks from five minutes before it was last seen, until its events say how it ended: 25 a pass for all the requests together. The operator of Base does the same for its accounts' Safes on Ethereum, on a timer of its own (below). |
| `MAMORU_RPC_OPERATORS` | `alchemy.com=alchemy,quiknode.pro=quicknode` | Who runs the nodes behind each provider domain, `domain=operator`, comma separated, over the defaults (otto/mamoru#613). A recovery is final only when two operators of `MAMORU_RPC_TRUSTED` say so, each on its own, and the upstream's (`RPC_URL`) is not one of them: two domains can resell the same nodes, so a domain nobody named does not count, and none counts while the upstream's own domain has no name here. With fewer than two the operator starts, says so in an `[alert]`, and no recovery starts or finishes there. Every start prints how many each chain has and who they are (`independent providers that confirm recoveries`): look at it at each deploy, because an account created with a recovery file gets Mamoru on Ethereum only while two of them read its home, and two of Ethereum its Safe there if that file left the home (otto/mamoru#613). A malformed entry refuses the boot. |
| `MAMORU_RECOVERY_WITNESSES` | none set | `none`, on a fork alone (a loopback upstream): its one node is all there is. Anywhere else, or with another value, it refuses the boot. |
| `MAMORU_HISTORY_CAP` | 40 | The main proxy of Base and of Monad (otto/mamoru#608). Requests a provider may spend per clock hour on the history ranges of each of these purposes: the search for what became of a lost engine op (`stranded`, and `stranded_near` for a recent one and `stranded_tip` for an old one at its end: both chains, every provider, at least 40 whatever is set here), and the principal scan (`principal`, Base only, providers with a quota; off by default: `MAMORU_PRINCIPAL_SCAN`). No other loop is capped: engine reviews and every decision or action path must not wait, and the flow-cover backfill narrows its page on a refusal (a page narrowed to 4 requests or fewer is no history), so it stays bounded by its own per-tick page limit. A history range is an `eth_getLogs` range that takes that provider more than 4 requests (the line #367 drew for the keyed fallback). A provider has a quota when `MAMORU_RPC_MONTHLY_BUDGET` (or its default) gives it a budget, or when it is a keyed fallback (`MAMORU_RPC_TRUSTED`), wherever it sits; the boot says which, and warns when the upstream has none. At the default, a 500k-block scan window on Infura (50 requests) is never read from it: without HyperSync the scan waits. The search asks for 100,000 blocks of Base (ten requests on Infura, four of those an hour) or 1,000,000 of Monad: one HyperSync request each, and narrower ones when a provider refuses them. 0: no history for the principal scan; the search keeps its share. Anything but a whole number refuses the boot. |
| `MAMORU_RPC_QUOTA_RESET_DAY` | 1 | `quiknode.pro=14`: the day of the month (UTC, 1 to 28) a provider's quota resets on, its billing cycle. |
| `MAMORU_RPC_ROUTERS` | none | Multi-provider routers (a Lasso RPC URL), comma separated, for the operator's own chain only. They carry sends only, after every other provider. Never trusted, never a decision read, never a log range or its witness: one URL picks a node per request, so two answers may come from different nodes. A router named as the upstream refuses the boot. Each must answer the chain id first. Set on the Monad unit (otto/mamoru#590); unset on Base. |

- **Who confirms a recovery** (otto/mamoru#613). On Base the upstream is Infura, and dRPC and Alchemy are the two that confirm.
  Alchemy is named by default and the other two are not, so what `guardian_recovery` needs there is their names and no other
  provider: `MAMORU_RPC_OPERATORS=infura.io=infura,drpc.live=drpc`, and a restart. Check it, and every other chain, with that
  chain's own environment: `bun apps/mamoru-operator/scripts/recovery-providers.ts --safe 0x<a deployed Safe> --chain 8453`.
  What a provider calls final is measured seven times against its head, both in one batch where it takes one, and the middle
  answer counts: on Monad finality is two blocks of 0.3 s, and a provider whose nodes are not at one block is off by one or two.
  The last three different blocks it called final are asked for again after the wait, of it and of the others, and must be the same
  ones. A cancel, and a finalize of ours, are confirmed by the receipt of their transaction: two of them give it, with the module's
  event, in the same block. An end without a transaction of ours to ask for (someone else finalized it, or others hold the Safe) is
  read by two of them in the state of the final block, by its hash. So each has to have that state: one that keeps the state of its
  last blocks alone confirms no such end, and the recovery then stays open and the account locked.
  The limit of it: dRPC is counted as one operator, and it is a router. It passes a request on to nodes of several companies and
  does not say which, so one of its answers can come from the company behind the upstream, or behind the other one that confirms.
  Two answers that agree are then one company twice. A provider that runs its own nodes would close that.
- **How a recovery stands on the other network** (otto/mamoru#613). The operator of Base finalizes the home of an account only when
  Monad says that the request there is due too, so it asks Monad itself: `MAMORU_MONAD_RPC_URL` and two operators of
  `MAMORU_MONAD_RPC_TRUSTED`, counted as above. It asks Ethereum the same way, of two operators of `MAMORU_L1_RPC_TRUSTED`. Without
  them no recovery of an account with a Safe there starts. The operator of Monad asks Base for one thing, that the home is recovered,
  of `MAMORU_HOME_RPC_URL` alone: a request whose time is over can be finalized by anyone, so on that answer hangs only which of the
  two goes first. Without it no recovery of an account with a Safe on Monad starts either. Each operator says at boot what it lacks,
  once every Safe of an account is recovered (`RECOVERS_EVERY_SAFE`); before that nothing needs it.
- **Recoveries at once** (otto/mamoru#613). Once a minute the operator follows every recovery, eight at a time, and skips the
  pass that is due while one runs. With every provider answering that is well under a second for each. A witness that hangs
  costs up to 5 s each time it is asked, twice at most for one recovery: with one down, about 48 that end together fill a
  minute, and above that they are looked at less often, never skipped for good. What they send goes one after another, and the
  relayer waits up to three minutes for the receipt of each: a finalize that is not mined holds the other sends, and one of the
  eight. A skipped pass is a log line with the accounts the running one is at; one that has run for six minutes is an
  `[alert]`, and again every hour.
- **A finalize with no outcome** (otto/mamoru#613). The record keeps the hashes, the relayer that signed them and its nonce.
  While nobody knows them another one is sent at that nonce, by the same relayer key alone. Nothing else ends the recovery before
  that nonce is spent in a final block, so after an hour it is an `[alert]`. Then: any other transaction of that relayer spends
  the nonce. With the key gone, anyone can call `finalizeRecovery(safe)` on the recovery module, and the recovery is found done.
- **A recovery whose end nobody settles** (otto/mamoru#613). Its request is gone and the module's events do not say how it ended, or
  two providers deny the block that this operator's node shows. From such a denial on, that the new passkey is an owner among others
  says nothing of the end: the event does, by two providers. It is linked only if they read it as an owner right before that, at home
  ready and at bound: one that was removed since stays as it is until a person has looked. It is asked again every minute, the account stays locked, and an
  `[alert]` says so, with the reason and the block to look from: on the first pass when no event says it, after an hour when the providers
  do not, and once a day. A search of the events reads pages of 1,000 blocks, from five minutes before the
  last block where the request was seen. All the recoveries together have 25 pages a pass, a minute each, and the watch has 25 of its
  own for each of its passes. They are shared out among the searches that lack some. A search that got to its end reads the new blocks and the five
  minutes before them. Once an hour it also reads again from its start to the first block that no longer had the request, for its event is
  in no later one (less often when that is more than two hours of blocks: after half of them). Look at the Safe in an
  explorer, not through this operator's provider: the module's events for it (`RecoveryExecuted`, `RecoveryCanceled`,
  `RecoveryFinalized`, `NonceInvalidated`), `getRecoveryRequest(safe)`, `nonce(safe)` and `getOwners()`. After a `NonceInvalidated`, which
  only the Safe itself can cause, the event of the end carries a higher nonce than the one that the file signed: it is that end all the same, and
  the operator does not take it. If another provider has the event, change the
  order of the operator's providers and restart: the search begins again and finds it in the next pass, or in as many as it needs at 25
  pages each when it is long. If it was cancelled and nobody serves the event, release the
  record: `POST /recovery-release/<account key>` on the operator's local port with the body `{ "reason": "<why, 8 characters or
  more>" }`, signed as the request in [hold-book.md](../hold-book.md). It is refused while a request waits on chain or its transaction is on
  its way. It frees the account for the owners it has now and the app is told nothing of the end, so never do it for one that was
  finalized: the new passkey would not sign in by itself (`force` is for that, and then the passkey is linked by hand, only when
  `getOwners()` still has it).
- **What a file signed stays good** (otto/mamoru#648). A recovery file signs for one nonce of one module, with no expiry: whoever has the
  signature can send it for as long as that nonce is unspent, the module is on and the file is a guardian there. So a first request
  does not end because the file asked again on another module, nor because its record was released. The operator keeps it on the
  account (`recoverySigned` in its state: module, nonce, file, new owner) until two independent providers have the nonce spent in a
  final block. Until then the app refuses to set up that same file on that module (`GUARDIAN_SIGNED_BEFORE`); a new recovery file goes
  in. An `[alert]` says it when a release leaves one good, and the watch says it once each time that its module is on with that file.
  Then ask the person whether they still want that recovery. If not, the account's passkey takes the file off, or the Safe itself
  calls `invalidateNonce()` on that module, which the app has no button for: that spends the nonce and nothing else. If somebody
  sends it first, it is a recovery like any other: the watch alerts, and the passkey can cancel it during the wait.
- **The recovery watch on Ethereum** (otto/mamoru#652). No operator serves the accounts' Safes there, so the one of Base reads them,
  at the address of every account: one `eth_call` a pass for each 33 accounts, 288 passes a day. It has a proxy of its own (`ethwatch`
  in the counters of `/metrics`) over `MAMORU_L1_RPC_URL` and `MAMORU_L1_RPC_TRUSTED`, and only when none of those answers over
  `MAMORU_L1_RPC_FALLBACKS`: the l1 account can be out of its day's quota for hours. In each of the two groups another one is the first
  each time. The same `eth_call` brings the time of its block, and one more than three minutes old gives its place to the next provider;
  with none newer the pass does not count. A new request, or one with a higher nonce, is kept and told to its owner once a second
  independent provider reads it at that block; while only one says it, ops is told so once a day and nothing is kept. What is kept and a
  later read contradicts is asked again of two before it goes. Each operator that `MAMORU_RPC_OPERATORS` names has one vote, and all the
  domains that nobody named have one together, for one company can run them: it takes two votes, and more than those that say another
  thing. By the same votes, while a request waits or how it ended is not known, the block of the read is asked of every provider (one
  header each a pass): without two that have it, as one of these last minutes, the pass does not count and the request is kept with the
  block it had. A pass looks at 10 requests where none was known; with more it does not count, ops is told once a day, and the next pass
  begins with another provider. Each start prints how many
  named operators it has, and with none it says in an `[alert]` that no new recovery there is told to its owner: name one more than the l1
  provider's, so that this does not end with its quota. Nothing is signed or sent through it, and the end of a request still needs two of
  the named ones. A pass that cannot read is not a whole one: after 30 minutes without one the ops channel gets the card "Vigilancia de
  recuperaciones ciega en Ethereum". The same card comes with no `MAMORU_L1_RPC_URL`, or with an operator from before this.
- **What was sent to Ethereum for an account** (otto/mamoru#613). A recovery is complete only once nothing sent there can still
  create a Safe of the lost passkey. `stateDir/bridge-out.json` keeps for that, under `onEthereum`, the highest nonce each
  relayer address signed for the account, and each userOp its owner signed that a later one does not cover. Keep the file when
  the relayer's key changes, and keep the old key until its last nonce is spent, or a transaction it signed stays open for good
  (a transfer of 0 from that address to itself spends it).
- **A transaction to Ethereum that the network lost** (otto/mamoru#613). The operator passes the ones of its present relayer by
  itself: a recovery at home ready for six hours that still waits for one makes the relayer send itself 0, from the day's
  budget and with the flag `guardian_recovery` on. That send is for the account's nonce and no other: it goes only while that is
  the first one missing, every address of `MAMORU_L1_RPC_URL`, its trusted ones and its fallbacks is asked, none has anything
  waiting there, and two different providers answer. When an
  earlier nonce is the one missing, or the nonce was signed for another account since, it waits for another send or for a person.
  One of an earlier key needs a person with that key.
- **Accounts marked `earlier`** (otto/mamoru#613). An earlier version kept none of the above. Its accounts are marked when this
  one first reads the file, and all of them again if what is under `onEthereum` cannot be read. With a Safe on Ethereum its
  owners say the rest. Without one a recovery stays at home ready, with the lock and a daily `[alert]`, until a person has shown
  that nothing of it is on its way. The hashes in the account's `routes`, `siblings` and `converts` do not show that: a later
  attempt wrote over the row of the one before, and a send that failed may have left no hash. What does, from outside the file
  and all in one final block of Ethereum:
  - for every address that has been the operator's relayer there, its transaction count is above the highest nonce it ever
    signed (its transactions in an explorer, and the operator's log for those that were never mined);
  - for its owner's userOps, the nonce of the EntryPoint (`getNonce(safe, 0)`) is above the highest one they signed, or the
    block's time is past the latest `validUntil` of them all. A userOp is valid for ten minutes after its prepare, by the time
    of the blocks and not by the clock.

  With both shown, take the mark out with the operator stopped. Without them the mark stays, and so does the lock.
- **Spent quota.** An answer that says the plan is spent (Alchemy's 429 "Monthly capacity limit exceeded", a 402,
  "insufficient credits", "quota exceeded") parks that provider until its reset: the time the answer gives (a
  `Retry-After` header, a date after "reset" in the message, within 40 days), else the next reset day at 00:00 UTC.
  One request a day asks it again, and a good answer clears the mark. The mark is kept in `stateDir/rpc-quota.json`
  by a hash of the URL. One `[alert]` line on the first refusal. When every provider a call may use is parked, one
  request a minute asks one of them; every other request fails at once with "every provider for this call is out of
  quota until ...", without a request.
- **Burst limit or failure.** An ordinary 429 keeps the provider out of the read spread for 10 s, a 5xx or a timeout
  for 30 s; it is still asked after the others. A method the provider does not serve, or a range it refuses, is not a
  failure.
- **Budget.** Each provider's use in its cycle is counted (`stateDir/rpc-usage.json`, `budget`). One `[alert]` line at
  70% and one at 90% per cycle, with the forecast date at the cycle's average rate. Only the Base proxy is counted;
  the Monad and Ethereum proxies of the operator are not.
- **History cap** (otto/mamoru#608: the principal scan on Base, the search for a lost engine op on Base and Monad). A history
  range is charged to its purpose's hourly window on each provider it is capped on before that one is asked, on every pass. A provider whose window
  cannot take it ends the walk over the providers: the ones after it are not asked, since without the cap they would
  only have been asked had it failed, so no read moves to a keyless node that would not have been accepted there. When
  nothing was asked, the request fails with JSON-RPC -32002, `history read capped for <purpose> on <label> until
  <hour>` (spent for now) or `... more than the whole window ...; never read from it`. When providers before it were
  asked and failed, their own error is returned. Never an empty list: the scan and the search stay where they were
  and ask again at their next run. The search asks for a page that was refused as too wide, or that failed, ten times
  narrower, down to 1,000 blocks, so each of its ranges is charged, whatever its size. An account waits for it, so on a
  provider of short ranges its hour is what reads two hours of the chain (at 100 blocks a request: 360 requests on Base,
  240 on Monad), and the setting only raises it: 0 stops the principal scan alone. A search that began in the last four
  hours is a purpose of its own (`stranded_near`) whose hour reads six, so an owner who withdraws now is not behind what
  an old search spends; an old one with one hour of blocks left goes on with the chain on a third (`stranded_tip`). A fork on this machine is
  never capped. One journal line per provider per hour; `/metrics` `rpc.historyCapped` counts the ranges the cap kept from a
  provider. The windows live in memory: a restart opens new ones.
- **Spread.** A read pinned to a block, and `eth_blockNumber`, start at a trusted provider drawn by weight among those
  not cooling. A read pinned to block N starts only at a provider that has shown block N (its head, or a block it
  returned), so a read and the simulation of the same decision see a block every provider asked has. For 30 s the
  served head does not step back when a provider behind the last one answers. Reads by tag or hash (nonces,
  receipts), sends and `eth_getLogs` keep the order they had. Public fallbacks never serve a decision read.
- `/metrics` `rpc.providers`: each provider of each proxy (`chain`, `monad`, `l1`) as `ok`, `burst_limited`,
  `failing` or `exhausted`, with `until`. `rpc.budget`: use, budget, percentage, cycle, reset and forecast by domain.

## App Worker: `ETHEREUM_RPC_URLS`

- A list of `https` URLs separated by commas, tried in the order written. At most three are used; anything
  that is not `https` is dropped.
- Keyed providers only. A public node can show an owner a notice that is not true.
- Each answer is checked on its own: the chain id, the block and both balances come out of one call to
  Multicall3, so a provider on another chain is refused and the next one is asked.
- Unset, the route answers "not observed" and the app shows nothing.
- The Worker has its own provider key. It does not share the operator's: the operator's hourly budget and
  ledger count only its own traffic, and a Worker secret is a different trust boundary.

Cost, and what bounds it:

- Normally one `eth_call` per account every 30 seconds at most, while that owner has the app open: each
  Worker isolate caches a good answer for 30 seconds and a failure for 10.
- One read is up to three `eth_call`s, one per provider, when the first ones fail.
- `OTHER_CHAINS_LIMIT` in `wrangler.jsonc` admits 6 reads a minute per account. Cloudflare counts this per
  location and approximately, so it is a brake, not an exact quota: an account reaching several locations
  can pass 6 a minute in total. When an isolate's table of 500 accounts is full, an admitted read is not
  cached, so the limiter is then the only bound for that account.
- Configured rate for one account in one location: 6 reads a minute, 18 `eth_call`s if two providers are
  down. This is the nominal rate, not a ceiling: the limiter's counters are eventually consistent and can
  let a few more through.
- The provider's own quota alert is the last line: keep it on for the key this Worker uses.

### Setting it (coordinator only)

The value is typed or piped into the prompt, never passed as an argument:

```sh
cd apps/mamoru-app
bunx wrangler secret put ETHEREUM_RPC_URLS --env beta   # beta first
bunx wrangler secret put ETHEREUM_RPC_URLS              # production
```

Check without printing it: `bunx wrangler secret list --env beta` shows the name. Then sign in on beta with
an account whose address holds USDC on Ethereum, or read Workers logs for `other chain not observed`: a
failing provider is named by its place in the list and a fixed reason, never by its URL.

### Rotating or removing a provider

Put the new list with the same command. A provider whose plan ends (QuickNode's free period ends on
1 January 2027) is removed from the list before that date; the notice keeps working on the other one.

## Fork tests: one pinned block, a cache on disk, an upstream of their own

The e2e scripts (`bun run e2e:smoke`) and the fork suites (`test/*-fork.test.ts`, the four `packages/account/**/*.fork.test.ts`)
fork Base, Ethereum and Monad with anvil. Anvil asks its upstream for every account, slot and code it reads the first time, and a
fork of the newest block starts at another block each run, so nothing it learnt is good for the next one (otto/mamoru#650: 14.3 M
QuickNode credits in 20 hours, 87 % `eth_getStorageAt` on Base). So every fork reads through the fork proxy
(`packages/scenarios/proxy/`, `startForkProxy`), which keeps what a suite reads on disk, in `~/.cache/mamoru-forks` (`FORK_CACHE_DIR`).

- **One pinned block per chain, made by `pin.ts` and nothing else.** `latest` is the pin: the upstream's `finalized` block (a reorg cannot
  take it back; on Base it is about three hours behind the head), in `<folder>/<chain id>/pin.json`; what is kept for it lives in `<folder>/<chain id>/<first 16 hex digits of its hash>/`, so a process still on an old pin writes in a folder of its own and cannot mix. A run that finds no pin for its chain
  (CI) forks the newest block and keeps nothing, and says so in one line. The pin is not renewed by itself, so a run weeks later starts
  from the same state and asks nobody. Renew one chain (it fails when the finalized block is the pin already, and it removes the folders of
  the old pins, and writes `pin.json` last): `BASE_FORK_RPC_URL=<node> bun packages/scenarios/proxy/pin.ts BASE_FORK_RPC_URL`, and `L1_RPC_URL`, `MONAD_RPC_URL` the same.
  On Monad it takes a block 500 under the finalized one (a node a little behind does not have a block two old). Then run the suites once with an upstream to fill it.
- **Its age.** Each proxy says the block and its age at its start. It warns at three days on Monad (the free upstream serves Monad only
  some days back: a block 135000000 answers and 125000000 does not) and at seven on the other chains, and stops at fourteen on all
  (`FORK_PIN_MAX_DAYS`, 0 for never). A pin that nobody renews makes the end-to-end set check an older chain every week, so **the run before a
  production release renews the pins**. With an upstream, the first read of a run compares the pin's hash with the chain's: a compare that
  fails (a timeout, a null, an error) stops the run and says that `FORK_CACHE_OFFLINE=1` runs without it, and a block that says another
  hash or another number for the pin's number stops it (exit 88): the disk would hold the state of a block that is not on the chain;
  `rm -r ~/.cache/mamoru-forks/<chain id>` and take a new pin. Every append starts and ends with a new line, so half a line left by a crash is a line
  of its own; ids are compared as text, and an answer is taken only when its id is the one sent.
- **What is kept.** A read pinned to a block number or hash: state (balance, nonce, code, storage, proof, `eth_call`), a block, its
  receipts, a transaction and its receipt (only with a block number that is not above the pin) and `eth_getLogs` over a bounded range under
  the pin. Never an error, a null, a tag that moves (`pending`, `safe`, `finalized` are refused), a block above the pin, or an **empty list
  of logs or receipts** (a `null` line on disk is skipped too), state or logs by a block hash that this run was not told of (the number of a block is learnt from `eth_getBlockByNumber` alone): a node that is behind answers `[]` with no error, so an empty one stays in memory for that run and never reaches
  the disk. A missing, null or `latest` block is the pin, for a read that is not kept as well. `anvil_*`, `eth_getAccountInfo` and
  `eth_getBlockAccessList` are answered "no such method"; `eth_send*` is refused (a fork reads and never writes to the upstream). The three fee reads have no block and are kept under the pin: the fees of the day of the fill. An answer that cannot be written (the folder is full or read-only) is held in memory for the run. One line per answer, appended whole; a crash leaves at most half a line, the
  next append starts on a new line, and a line whose value does not parse is not served. No URL or key is written there.
- **A node that lacks state** can answer `0x` or zero with no error. The proxy stops the run (exit 90) on one case it can see: `0x` as the code of
  an address that the same run has seen with code at that block or an earlier one (`SUSPECT` in the log, `suspect` in `stats.jsonl`), whether the answer comes from the upstream or from the disk. A zero
  slot it cannot tell. To drop one chain's cache: `rm -r ~/.cache/mamoru-forks/<chain id>/<hash folder>`; the pin stays. A block answered for another
  number than the one asked is an error and is not kept.
- **A suite that needs the newest block says so.** `startForkProxy(env, { newest: true })` forks the head of the moment and keeps nothing:
  `e2e-eth-convert`, `e2e-bridge-out`, `e2e-l1-userop` (userOps signed against the wall clock: `BRIDGE_SIMULATION` on a pin ten minutes
  old, `CONVERT_PRICE_UNAVAILABLE` on one an hour old) and the Ethereum describe of `approving-signer-fork` (Chainlink's ETH/USD must be
  minutes old). The Base e2e scripts (`armed`, `fork`, `v4`, `guard-history`) and every other fork suite passed on a pin 46 hours old, with
  the fork's clock moved to now (`catchUpClock`; `recovery-fork-world.ts` does it when the fork is over a minute behind). Two more are
  special: `e2e-monad-fork` forks the manifest's block 119355280, which only an archive node serves (ask for it by name,
  `E2E_MONAD_RPC_URL=<that node>`; once filled it needs nobody), and `e2e-rpc-count` fails on any upstream (no pinned owner holds 3 to 40
  positions any more; not a cache matter).
- **No default upstream, and each suite says its chain.** With its variable unset (`BASE_FORK_RPC_URL`, `L1_RPC_URL`, `MONAD_RPC_URL`,
  `MONAD_FORK_RPC_URL`, `E2E_RPC_URL`, `E2E_L1_RPC_URL`, `E2E_MONAD_RPC_URL`) a suite stops and names it: a default is a node the live
  operators use (the first fill left `E2E_*` unset on `approving-signer-fork` and 13,000 calls went to one). Each suite gives
  `startForkProxy` the chain it forks (`chainId`): it is compared with the upstream's `eth_chainId`, and with no upstream it is the only
  way to know which pin to read. e2e-all hands every `FORK_*` variable on to the scripts (it clears only the production ones).
- **Limits.** `FORK_UPSTREAM_CAP` (default 100000; 0 for none) counts every request that goes out of the process, retries included, for
  all its proxies together; at the limit the process stops with `[fork-cache] STOP: …`, exit 86, and its anvil with it. An upstream that gives up (an HTTP failure, a rate limit that outlasts the wait) stops it with exit 89, not an answer that a test expecting a refusal could take for one; a call, and the reads of a start before it, keep within one deadline of 40 s; an upstream's error goes on as its code and its message only. `FORK_CACHE_MAX_MB`
  (default 4096) is the size of the whole folder: past it nothing more is kept, said once; nothing is evicted. Every anvil that forks through the proxy has `--no-storage-caching`: anvil's own cache under `~/.foundry/cache` would keep what the proxy refused to. A cap, a size or an age
  that is empty or not a whole number is refused. A rate limit (code 429, as a number or as text, or a text that names a rate and is not a revert) is asked again, like a timeout, for up to 40 s in all. An answer is a JSON object that carries the
  id of its call, as text, and for a block a number, hash and timestamp that are hex of the right form: anything else (`id: null` from a
  gateway that limits before it reads the body, a batch with one missing, a body that is not an object) is no answer and is asked again, then it is a give-up (exit 89), never an error handed to anvil. So is an answer with neither result nor error, and a body that has two replies of one id. What cannot fail for a good reason (`eth_getStorageAt`, `eth_getCode`, `eth_getBalance`, `eth_getTransactionCount`, `eth_getProof`, the block reads) is held to more: any error ("missing trie node", "header not found"), a missing result, one of the wrong form, a block of another number or of another hash than the one asked is no answer either (the forms: a slot is `0x` and 1 to 64 hex digits, a balance and a nonce at least one digit, code an even number of digits, a proof has its address, balance, nonce, storage hash and storage proofs; `0x` alone is no slot, balance or nonce, since a node without the state says it); a null block is no answer at or under the pin or for a hash this run knows, and is one above the pin or for a hash it does not; an error that is not an object with a code or a message is no answer; no request starts after the deadline; `eth_call`, `eth_getLogs` and the estimates keep giving their errors. `FORK_CACHE_OFFLINE` takes `1` or nothing: any other value stops the run. The text of an upstream's error has its URL, host and key taken out. The limit is a safe integer; `pin.ts` goes through the same limit. **`FORK_CACHE=0` is gone**, with the direct proxy it
  delegated to: a run that sets `FORK_CACHE` at all stops (exit 87); a suite that needs the head of the moment says `newest`.
- **Upstream switched off.** `FORK_CACHE_OFFLINE=1` never asks anyone: what is on disk is served, and the first read that is not stops the
  process (exit 87) and says which. A suite that asks for the newest block stops too with it. No variable with a
  URL is needed. The proxy stops its own children (the suite's anvil) when it stops the process; e2e-all also kills the whole group of a
  script that ends; if `pkill` is missing or fails it says so. A script that wants a URL before its proxy starts (its own check of the variable) needs one even with `FORK_CACHE_OFFLINE=1`: give it any value, nothing is asked.
- **Counts.** Each proxy appends one line to `<folder>/stats.jsonl` when it ends: suite (`FORK_CACHE_LABEL`; the script name under `e2e-all`),
  calls received, served from disk, asked of the upstream (by method), HTTP requests that carried a batch, `suspect`.
- **A second run is cheaper, not free.** What a run makes up is new each time: the accounts and salts it creates, the signatures and
  deadlines it computes from the wall clock (and the storage slots keyed by their hashes), and the blocks it reads at `head - n` of its own
  local chain, whose head moves by a few blocks from run to run. The fork test suites make little of that and, run two or three times, settle
  at a few percent of their first run's requests; the e2e scripts keep asking for a third to nearly all of it. With the upstream switched
  off, a suite passes when it reads only what an earlier run read.

### Upstream of the forks

The forks' upstream is never a node the operators use: not in `MAMORU_RPC_FALLBACKS`, `MAMORU_RPC_TRUSTED`, `MAMORU_RPC_ROUTERS`, `RPC_URL`
or any other list of an operator's env, nor in the defaults of `apps/mamoru-operator/src/rpc-proxy.ts`. A fork suite has no default:
with its variable unset it stops and names it. Check a candidate by host name only, never by opening an env file to read it:

```sh
# prints the host names that the operators' env files name, never an address with its key; the candidate must not be among them
grep -rhoE '://[^/:@ ,"]+' ~/.config/mamoru-operator*/env | sort -u | grep -iF tenderly
# and the labels the running operators report: `rpc.providers` of /metrics names each provider by its domain
```

The forks' upstream is the **Tenderly public gateway**, which needs no account or key (the operator deploy of 1 January takes it out of
the operator's fallbacks, so that it stays for the forks alone):

| Chain | Variable | Value |
|---|---|---|
| Base | `BASE_FORK_RPC_URL`, `E2E_RPC_URL` | `https://base.gateway.tenderly.co` |
| Ethereum | `L1_RPC_URL`, `E2E_L1_RPC_URL` | `https://mainnet.gateway.tenderly.co` |
| Monad | `MONAD_RPC_URL`, `MONAD_FORK_RPC_URL`, `E2E_MONAD_RPC_URL` | `https://monad.gateway.tenderly.co` |

What it gives: free, no key, state served at least 200,000 blocks back on the three chains (checked 31 Dec 2026 with `eth_getCode`
and `eth_getStorageAt`). That depth is why it fills the Ethereum and Monad caches: QuickNode's nodes for those two answered
`state not available: historical state` for the pin once it was about half an hour old, and a fork that reads state the cache
does not have yet then dies. What it does not: a rate above about 50 requests in one burst gets
`-32005 rate limit exceeded` (the fork proxy asks again, up to 40 s, as it does for a 429), and its quota is not published, so
the cap above is the guard. A free Tenderly account would give a key with a higher rate; none was created for this. Paid plans and extra
free accounts of a provider are not used for forks. There is no second upstream: one the operators also use would put the forks'
load on the nodes the live operator needs.

### Running them after QuickNode

```sh
# the smoke set, free upstream for what the cache does not have
E2E_RPC_URL=https://base.gateway.tenderly.co E2E_L1_RPC_URL=https://mainnet.gateway.tenderly.co \
  E2E_MONAD_RPC_URL=https://monad.gateway.tenderly.co E2E_JOBS=3 bun run e2e:smoke --policy

# a recovery fork suite, one file per process (the same for every file; the switches are in the table of the test's header)
cd apps/mamoru-operator
BASE_FORK_RPC_URL=https://base.gateway.tenderly.co L1_RPC_URL=https://mainnet.gateway.tenderly.co \
  MONAD_RPC_URL=https://monad.gateway.tenderly.co E2E_L1_RPC_URL=https://mainnet.gateway.tenderly.co \
  MAMORU_GUARDIAN_FORK=1 MAMORU_BACKUP_OWNER_FORK=1 MAMORU_APPROVING_SIGNER_FORK=1 MAMORU_GUARDIAN_RECOVERY_FORK=1 \
  bun test --timeout 600000 test/guardian-team-fork.test.ts

# the same with no upstream at all: what is on disk is served, the first read that is not stops the suite and is named
FORK_CACHE_OFFLINE=1 MAMORU_GUARDIAN_FORK=1 bun test --timeout 600000 test/remote-guardian-fork.test.ts
```

`FORK_CACHE_LABEL=<name>` names the run in `stats.jsonl`. To count what a run asked: `jq -c '{label,upstream,hits}' ~/.cache/mamoru-forks/stats.jsonl | tail`.
Running a suite two or three times with an upstream before the plan ends is what fills it.
