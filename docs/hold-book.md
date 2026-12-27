# Runbook: the hold book of an account on `70 / 30`

For the coordinator. The book (`holdBook` in `accounts.json`) says how much bitcoin is left to buy for an account (spec 020, HB-07 to HB-17).

## When it is in doubt

The log and Mattermost say `hold book of <key> not believed: <why>`. While it lasts the account buys nothing and its USDC goes to the vault. Withdrawals, `100% vault` and a Stop work. No money is at risk, so there is time to look.

It happens when the chain has an operation the state file does not know (a file older than the chain, or a transaction signed for the Safe in another wallet app), when a vault lost money, or when ops asked for it.

## After restoring a state file

A restored file may be older than the chain. The counters catch it on their own, and marking the books covers what they cannot see.

**Before the operator starts**, in the restored state directory:

```sh
jq --arg at "$(date -u +%FT%TZ)" '(.accounts[] | select(.holdBook and (.holdBook.doubt | not)) | .holdBook.doubt) = {at: $at, why: "state restored"}' accounts.json > accounts.json.new \
  && chmod 600 accounts.json.new && mv accounts.json.new accounts.json
```

`mamoru-failover activate` does it on its own before it starts the operators. With an operator already running, send `doubt` for each account with a `holdBook`:

```sh
# On lady, with OPERATOR_SECRET in the environment (never on the command line). Local port of the operator of that chain.
KEY=<account key> ACTION=doubt REASON='state restored from <bundle>' bun -e '
import { opsRequestSignature } from "@mamoru/operator-auth"
const { KEY, ACTION, REASON, DUE, OPERATOR_SECRET, OPERATOR_PORT } = process.env
const path = `/hold-book/${KEY}`
const body = JSON.stringify({ action: ACTION, reason: REASON, ...(DUE ? { dueUsdc: DUE } : {}) })
const ts = Math.floor(Date.now() / 1000)
const r = await fetch(`http://127.0.0.1:${OPERATOR_PORT}${path}`, { method: "POST", body, headers: { "x-mamoru-ts": String(ts), "x-mamoru-sig": await opsRequestSignature(OPERATOR_SECRET, path, body, ts) } })
console.log(r.status, await r.text())'
```

## Clearing it

1. No operation sent before the restore can still execute: each one of the engine used its nonce or is past its expiry, and every withdrawal or Stop either used its Safe nonce or, by the relayer's own record, was never sent. The operator refuses with `HOLD_BOOK_BUSY` while it knows of one on its way.
2. Work out what was left to buy. Start from the last amount somebody fixed: `open.due` at `open.block` of the book, or the last clear in the log (`hold book of <key> cleared by ops`) if that is later. A clear replaces everything before it, and nothing up to its block counts again. From the next block on, in block order, and within a block in the order of this list:
   - each entry of `open.added` adds its `amount` once, at its `block`, however many deposits it counted. A deposit after `open.mark` is in none: it adds, last of all, 30 % of what no withdrawal took from it (`holdOut.fresh`, the oldest first, and only from what came in by its `holdOut.through`);
   - each buy takes the USDC it spent on chain, and each withdrawal its `holdOut.due`; never below 0;
   - each cut (`open.cuts`) lowers it to the cut's `due` when it is above.

   **If the start or anything after it cannot be shown, it is 0**: the owner keeps the bitcoin there is, and choosing `70 / 30` again on top of it buys nothing (HB-08). To go back to 30 % the owner chooses `100% vault` and then `70 / 30`.
3. Send the same request with `ACTION=clear DUE=<USDC base units>` and the reason. The log says `hold book of <key> cleared by ops`.

The owner does not have to choose again.
