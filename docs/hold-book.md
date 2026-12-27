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

`mamoru-failover activate` starts the operator itself, so there it is done right after, for every account with a `holdBook`. An operation sent before the restore and not seen yet has the nonce the next one would use, so only one of the two can execute. Send `doubt`:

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
2. Work out what was left to buy: 30 % of what the account was worth when its pools were empty (savings apart), less the bitcoin it already had then, plus 30 % of each deposit since, less the USDC its buys spent on chain, less what withdrawals took and less any cut (`open.cuts` of the book in the state file: `due` was lowered to the USDC there was). **If it cannot be shown, it is 0**: the owner keeps the bitcoin there is, and choosing `70 / 30` again on top of it buys nothing (HB-08). To go back to 30 % the owner chooses `100% vault` and then `70 / 30`.
3. Send the same request with `ACTION=clear DUE=<USDC base units>` and the reason. The log says `hold book of <key> cleared by ops`.

The owner does not have to choose again.
