# Runbook: the first recovery on beta

For the coordinator (otto/mamoru#613). One account on beta, made for this, goes through a whole recovery with its recovery file, the wait included, before the flag is on for anybody else: first a rehearsal that is cancelled, then the real one. Nothing of it was run when this was written. No address, key, password or name of the run goes in this repository or in a ticket.

A Safe recovered alone that stays **On hold** with no signer left to cancel it has a page of its own: [recovery-on-hold.md](recovery-on-hold.md).

It needs the start of a recovery (acba6d570) on both operators, and that and its follow-up (the change that added this file) on the beta Worker.

**What production runs is a check, not a fact.** On 30 December 2026 (e86049b) it had no recovery routes, so nothing there touched the rows of this run. While the run lasts, before any release of app, look that the commit that goes out has the start in it: `git merge-base --is-ancestor acba6d570 <commit>` exits 0. One cut from an older `main` could bring older routes and an older sweep to the database that both share: hold it until the run ends.

## Before

1. Deploy the operators first, then the beta Worker. At its start the Base operator prints `independent providers that confirm recoveries`, which must say 2 or more for chain 8453 and for chain 1, and must not print `recoveries cannot finish`: it needs two independent providers in `MAMORU_RPC_TRUSTED` that `MAMORU_RPC_OPERATORS` names, and `MAMORU_L1_RPC_URL`. Without them every start is refused, and the page only says that Mamoru cannot recover the account now: the reason is in the operator's log (`a recovery was asked for and refused`).
2. The beta Worker needs two https addresses in `BASE_RPC_URLS`. With one, every challenge answers `CHAIN_UNREADABLE`.
3. The relayer can pay on Base: in the metrics of the Base operator, `relayers` with role `operator` and chain 8453 says `low: false`. It pays the start, the cancel and the end.
4. The binding answers. The operator tells the Worker of `MAMORU_SETTINGS_URL` how a recovery ended, which is beta in both operators (read on 30 December 2026), so it does not wait for any deploy of app. Two things to **see**, with nothing on chain:
   - A settings pull that worked since the last deploy of either side. In the metrics of the Base operator, `settings` has `source: "d1"`, `lastError: null` and a `lastPullAt` of the last minutes. The operator signs the pull and checks the answer with the same secret, so this shows that the address and the secret are right. A log without `[settings] pull refused or failed` shows nothing by itself.
   - An unsigned `POST /api/internal/recovery-state` to beta, with `{}` and the header `Origin: https://beta.mamoru.lol`, answers **401**: the route is there. It says nothing of the secret. A 404 is an older Worker. Without that header the answer is 403 `AUTH_ORIGIN_REJECTED`, whatever the Worker is: that says nothing.

   Both again on day 6.
5. Create the account on beta with a virtual authenticator, and keep its credential with its private key (`WebAuthn.getCredentials`), outside the repository. After the passkey, beta asks for "Add a second way in" and shows no deposit address before it. **Choose "Recovery file", not a wallet:** that file is the one this whole run uses. Choose its password, download it, open it once when the page asks, and keep it with its password. **One passkey and no other signer:** a recovery leaves the new passkey as the only owner, so a signer added before is gone after it. Add one after the recovery: it is what lets the file be removed then.

   The page then asks the passkey to authorize the investing. Approve it: the operator prints `[armed]` with the account, and nothing is on chain yet. Look at what was authorized, in the state of the Base operator, read only: `jq '.accounts["<account key>"].armed | {remote, reserveDeadline, policy: .grants[0].grant.policyId}' accounts.json`. `remote` and `reserveDeadline` have to be null and the policy one without a part on Monad (`conservador-live-v8`): an account with a second Safe is refused.
6. Deposit USDC on Base, about 20 so that it opens positions. **The deposit does the rest:** the operator looks every 15 seconds in the first hour, then every minute for a day and slower after that. From 1 USDC on it creates the Safe, with the file as its guardian, and starts investing in the same go. Below 1 USDC nothing happens and a withdrawal is refused: add what is missing. Do not move anything from Ethereum while the run lasts: it can give the account a second Safe.
7. Name the account by its key in `approve_any_passkey` and then in `guardian_recovery`, **before step 10**. Never `beta` in these two: anybody can sign up there. The other two that it needs, `recovery_alert_banner` and `account_security`, cover it already if `beta` is in their list. `second_passkey_live` is on already. Until `guardian_recovery` names the account Mamoru recovers nothing with its file, and no page says so.

## The credentials

The browser of a virtual authenticator forgets it when it closes. Export each credential after **each** use. With a new one goes its public key, which the page keeps as `{ credentialId, x, y }`: before "Start" in `sessionStorage`, in `mamoru.recovery.passkey:<address of the account>` of that tab; after it in `localStorage`, as `passkey` inside `mamoru.recovery`. Keep the whole of `mamoru.recovery` then: it is what opens "See your recovery" in another browser. The counter: a sign-in (and a change of strategy, and the support link) is refused when the counter of the assertion is not higher than the last one Mamoru saw for that passkey, unless both are 0; the refusal is a 401 with `signature counter did not increase` in the Worker's log. An old export signs with an old counter, so it is refused there. It is not lost: import it with a higher `signCount`. An approval, a cancel and the recovery itself do not look at the counter.

**To try a credential from its import, with nothing sent** (steps 10, 15 and 19): on `https://beta.mamoru.lol`, in the browser it was imported to, in the console, with the public key that was kept **from the browser that made it**, not one worked out from the export:

```js
const kept = { credentialId: '<credentialId>', x: '<0x…>', y: '<0x…>' }
const bytes = (b64) => Uint8Array.from(atob(b64.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))
const hex = (h) => Uint8Array.from(h.slice(2).padStart(64, '0').match(/../g), (b) => parseInt(b, 16))
const join = (...parts) => Uint8Array.from(parts.flatMap((p) => [...new Uint8Array(p)]))
const c = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: location.hostname, userVerification: 'required', allowCredentials: [{ type: 'public-key', id: bytes(kept.credentialId) }] } })
const der = new Uint8Array(c.response.signature) // 30 len 02 len r 02 len s
const s = 4 + der[3]
const half = (at) => join(new Uint8Array(32), der.slice(at + 2, at + 2 + der[at + 1])).slice(-32)
const key = await crypto.subtle.importKey('raw', join([4], hex(kept.x), hex(kept.y)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
const signed = join(c.response.authenticatorData, await crypto.subtle.digest('SHA-256', c.response.clientDataJSON))
;[c.id === kept.credentialId, await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, join(half(2), half(s)), signed)]
```

**It worked only when the answer is `[true, true]`.** `[true, false]` is a credential with the right name and another private key: it would sign for nobody's account. `[false, true]`: `credentialId` is not in the form the page keeps (base64url). (Tried when this was written: a passkey that the page made, imported in another browser, gives `[true, true]`; the same id with another key, `[true, false]`; not imported, `NotAllowedError`.) A `NotAllowedError` proves nothing: the browser does not have it, or the prompt was refused. In any case but the first, stop. Do not try it with a sign-in: Mamoru does not know the new passkey until the recovery ends, so a sign-in with it is refused and says nothing.

## After each start

**Its new owner, worked out before "Start".** It comes from the public key that was kept, `x` and `y`, and from nothing else. In `apps/mamoru-app` of a checkout:

```sh
bun -e "import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'; console.log(recoveryPasskeyOwner(BigInt('<0x… x>'), BigInt('<0x… y>')).address)"
```

Write it down: it is the only address to compare with. `newOwner` in the answer of `POST /api/recovery/prepare` has to be the same; a refused prepare has none. **Never take it from the operator's record or from the chain:** they say who asked, and that can be somebody else.

The operator's record, only to find a transaction: `jq '.accounts["<account key>"].guardianRecovery | {state, owner, txHash}' accounts.json` in the state of the Base operator, read only.

If the page does not say until when it waits, the run is not left there.

- **"Sending the request"**: wait, up to half an hour. After that, read the chain, as below.
- **"The answer was lost", "Not confirmed" or "Not found"**: the request may be on its way, and what was signed can land on any later day and start its own 7 days then. In the browser that has it (or in one with the credential and `mamoru.recovery` imported) open `https://beta.mamoru.lol/#recover`, "See your recovery", "Ask for it again", with the same file and **the same passkey**, until it says that it waits.
- **"Your first request is still on its way"** when it is asked for again: the operator refuses that same passkey too while the first transaction is pending somewhere (`RECOVERY_PENDING`), and it said that this attempt is the one. Wait a few minutes and ask again. After half an hour of it, read the chain, as below.
- **Any text with "already waits"**, at the first press or when it is asked for again: read the chain **at once**, before anything is pressed again. The text does not say whose it is.

**To read the chain:** `getRecoveryRequest(safe)` on the module, and its new owners. Every "on chain" of this page is read **from a provider that the operator does not use**, because one that gives the operator false data would give the same to a check made against it. Another host is not enough: two of them can be the same company, or resell the same nodes. It is one that somebody else runs, on nodes of its own, and that is behind none of the URLs of the Base operator, the public ones included. It is chosen before day 0, and then it answers `8453` to the first of these (`OWN_RPC` below):

```
cast chain-id --rpc-url "$OWN_RPC"
cast call --rpc-url "$OWN_RPC" 0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2 'getRecoveryRequest(address)((uint256,uint256,uint64,address[]))' <safe>
cast call --rpc-url "$OWN_RPC" <safe> 'getOwners()(address[])'
cast call --rpc-url "$OWN_RPC" <safe> 'getThreshold()(uint256)'
```

`(0, 0, 0, [])` is empty; the third number is the time it ends and the list its new owners. To see that something is over, and not only that it waits, add `--block finalized`.

- **Empty**: nothing waits there yet. Keep the passkey and the attempt, and do not make another passkey. Look at the record of the operator (above) and at its transaction, wait a few minutes and read again. Ask again, with the same passkey, only once that transaction is pending nowhere, or if there is no record. If the `owner` of the record is neither the address written down for this one nor the one of the rehearsal, go to *If it is somebody else's*. After half an hour of an empty answer with nothing pending, stop and look into it; still no other passkey.
- **The address written down for this one, alone**: it is this recovery. Ask for it again, or open the page again, until it shows it.
- **Any other owner, or no address written down to compare with**: take it for somebody else's, and go to *If it is somebody else's*.

**Never make another passkey** while the first request can still land: only the first one is accepted for it. The one exception is a definitive refusal: the page gives its reason, does not say that a request can still arrive, and after a reload it has no "See your recovery" that was not there before. That attempt never happens, and another try, with this passkey or with a new one, is a new start. "Already waits" is not one of those until the chain was read.

## If it is somebody else's

Whoever asked has the file and its password, and can ask again after every cancel. The run is over, but the account is not left alone until that file can do nothing:

1. Cancel with the first passkey, from Home or Security, as soon as it shows on chain: **one try, and go on to step 2 at once**, whatever it answers.
2. Take all the money out with the first passkey. It can until a recovery is finished, so nothing holds this back: if the cancel did not land, try it again between one withdrawal and the next, and after the last, until it does. Anybody can finish that recovery when its wait ends. The account invests: withdraw what the app lets out in one go (it closes the positions it needs), then stop, and withdraw the rest. Then see that nothing is left in a position, lent, or as USDC in the Safe.
3. Add a second signer, and with it in, remove the file. Read the module on chain: the file is no longer in `getGuardians(safe)` and nothing waits in `getRecoveryRequest(safe)`.
4. Until step 3 is seen on chain, read `getRecoveryRequest(safe)` at least once a day, and cancel whatever is there. Keep every credential until then.

If step 3 cannot be done, the account stays empty and is not used again.

## Day 0, the rehearsal

8. The file is set up since the Safe was created, so there is nothing to approve: this step only looks. Security says that the recovery file is on. On chain, once the Safe is there, `getGuardians(safe)` on the module is the address of the file, alone, and `threshold(safe)` is 1. The Safe has one owner, and the account has its positions. If any of it is not so, stop.
9. **The first passkey, out of its browser.** Export it, import it in a clean browser and sign in with it at `beta.mamoru.lol`. Home opens there. Keep that browser: the cancel is made from it. Export it again.
10. In another browser with no session and a new virtual authenticator, open `https://beta.mamoru.lol/#recover`, "I already have an account", "Recover your account". Give the address, the file and its password, and create the passkey, until the page says "Your new passkey is saved". **Stop there.** Export the new credential, import it in another clean browser, and try it there from the console, as *The credentials* says. Work out its new owner and write it down, as *After each start* says.
11. Only if both credentials worked from their import, press "Start". (If the new one did not, close the page and do step 10 again: nothing was sent.) Then *After each start*. Write down the time shown: it is this one's **T**. Leave this page open.
12. While it waits, two tries that have to be refused, one by one, with nothing sent. They are made here and not in the real one so that the cancel takes away whatever they caused.
    - In a third browser, the same file and account with another new passkey. Before the press, do with that passkey what step 10 does: exported, imported, tried, its new owner written down. The page says that a recovery already waits, and this once it is the one of step 11. Read `getRecoveryRequest(safe)` right after it.
    - Another account's address with this file: Mamoru cannot recover this account with a file now. Read `getRecoveryRequest(safe)` again.

    Both times it still has the new owner and the time of step 11. If it shows the new owner of this step, the refusal did not hold: go to step 13 at once, and the run ends with its checks. If it shows any other owner, go to *If it is somebody else's*, whatever a cancel does after. The passkey of this step is kept until the checks of step 13 pass, all of them, and thrown away then.
13. In the browser of step 9, Home shows the notice with its button, "It wasn't me: cancel". **Cancel there.** (Security has a cancel too while one waits, "Cancel recovery".) The page of step 10 says "Stopped" only once the block of the cancel is final, about 20 minutes. Wait until it does. That is what the operator read; the checks are these, asked of the provider the operator does not use, and in this order:

    - **The receipt of the cancel.** Its hash is in the operator's log, `recovery cancelled tx 0x…`, and the events of the module have it too: `cast logs --rpc-url "$OWN_RPC" --from-block <the one of the request> --address 0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2 'RecoveryCanceled(address indexed,uint256)' <safe>`. `cast receipt --rpc-url "$OWN_RPC" <tx>` says `status 1 (success)`, and among its logs there is one of the module, `0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2`, whose first topic is `0x81da66c7aac3ee4365918a5d70f73e846a59e8a8af01ef155e86518190490519` (`RecoveryCanceled`) and whose second is the address of the Safe.
    - **Its block is final, and it is the one of the receipt:** `cast block --rpc-url "$OWN_RPC" finalized --field number` is its `blockNumber` or higher, and after that `cast block --rpc-url "$OWN_RPC" <its blockNumber> --field hash` is its `blockHash`. Another hash: a reorganization took that receipt away, and maybe the request with it, whose signature can still be used. Then the check has failed.
    - **Then**, with `--block finalized`, `getRecoveryRequest(safe)` is empty and `getOwners(safe)` is the owner of before, alone. Read before that block is final, an empty request can be the one from before the start, and says nothing.

    Without all three the request may still be waiting, and its new passkey can become the only owner: keep every credential, the ones of steps 10 and 12 too, and find out why before anything else.

    **Once it says "Stopped", close that page**, and do not ask for that recovery again from anywhere. Opened later in the same browser it still says "Stopped", because the page saw the end and kept it. A copy that did not see it (the credential and `mamoru.recovery` in another browser) says "Not found" and that it may still arrive: it cannot, the cancel used its nonce. After day 7 both say "Other signers" with "Contact support": the account has the signer of the real one.

    **If the cancel fails, read `getRecoveryRequest(safe)`:** what waits there is what will happen. If its new owner is one that was written down in step 10 or 12, and its credential answered `[true, true]` from its import, **that one is the real recovery.** Do not start another. Keep every credential and go on from step 16 with its T: all that follows applies to it. Try the cancel again until T minus 2 hours. **If one lands after all, the recovery has stopped:** leave the steps from 16 on, and come back to the checks of this step ("Stopped" on the page, and the three on chain). Only then is step 14 next, and not if a try of step 12 was not refused: that ends the run.

    If it is any other owner, go to *If it is somebody else's*.

    **If the page says "Stopped" and the module is not empty**, that is another request, made after the cancel: read its owner at once and go to *If it is somebody else's*.

## Day 0, the real one

14. It can start as soon as the page of step 10 says "Stopped" and the checks of step 13 passed, the same day: with the cancel final the operator frees the account, and keeps of that one only how it ended, which is what its page reads, and the Worker does not count a recovery whose passkey is not an owner. Before that it is refused, `RECOVERY_PENDING`. The operator's test shows that a second one is **prepared** then, not that it is sent: this start is the first time that happens.
15. In a clean browser with a new virtual authenticator, step 10 again with a new passkey: made, exported, imported in a clean browser and tried, and its new owner worked out and written down, all **before** "Start". Then start, and *After each start*. If it says that a recovery already waits, read `getRecoveryRequest(safe)` **at once**, before pressing again. Empty: either the cancel is not final for the operator yet or this one is on its way, so keep the passkey and the attempt, look at the record and its transaction, wait a few minutes and read again before each press; no other passkey. The address written down for this one: ask for it again until the page shows it. Any other: *If it is somebody else's*.
16. Look at: the page says until when; `getRecoveryRequest(safe)` has the new owner that was written down, alone, and the same time; the operator printed `recovery requested by the recovery file`; the ops channel got its alert; Home, with the first passkey, shows the notice. Write down the time shown, **T**. The last hour to cancel is **T minus 2 hours**: a cancel needs a passkey, a send and a block, and this leaves time to try twice.

## Each day until it ends

17. The page, opened again: `waiting`, the same time as on day 0. Home with the first passkey: the notice is still there. The operator: no line of `[guardian-recovery]` that says `not read` pass after pass, no `[alert]` on this account. On chain: the same request, with the same owner and time, asked of the provider the operator does not use. This read is the one that counts: the operator's own watch can stay silent for a request after a reorganization. What it leads to, here and in step 16:

    - **The owner written down for this one, alone, and the T of step 16**: go on.
    - **Any other owner, or one more**: *If it is somebody else's*, at once.
    - **Empty, or that owner with another time**: stop. T does not count any more, and no other recovery is started. Find out why before going on: the log and the record of the operator, the request's transaction and its receipt, and the events of the module for this Safe. Keep every credential, and read again every few minutes meanwhile.

    If a deploy happened, look again right after it.
18. The flags still name the account. `guardian_recovery` off means that Mamoru's operator does not finish it (RC-50); on again, it does at the next pass. **It is not a stop:** from T on anybody can finish it on chain.
19. Day 6: steps 3 and 4 again. Then the new passkey: import its latest export in a clean browser and try it from the console, as *The credentials* says, with the public key kept on day 0. **If it does not answer `[true, true]`, cancel:** in a day it would be the only owner. Whether the cancel landed or not, take all the money out with the first passkey right after, as step 2 of *If it is somebody else's* says: withdraw, stop, withdraw the rest, and see that nothing is invested, lent or left. If the cancel failed, go on trying until it lands. Keep every credential, the first one too, until the cancel is final on chain. If it did answer, decide. This is the day to cancel, if it has to be.

## Day 7

20. Nobody has to do anything. The Base operator finishes it within a minute or two of T. It needs what steps 1 and 3 say, the three flags, no Safe of the account on another network, and Ethereum readable at a final block.
21. Do not deploy an operator from T until the page says that the account is recovered (about 20 minutes). A finalize that is on its way survives a restart; this is only so that the run says one thing at a time.
22. Look at: the operator says `recovery finalized`, once that block is final `recovery ... complete`, and then `the app was told`; on chain the owner is the signer of the new passkey, alone, with threshold 1, and the file is still a guardian. The page goes from waiting to recovered only after that.

    **"Recovered" on the page is not enough.** Read `getOwners(safe)` and `getThreshold(safe)` at a final block from the provider the operator does not use. **Keep the first passkey until that read says that the new one is the owner**, alone and with threshold 1: if the operator had been given false data, the first one would still be the owner on chain, and the only one that can move the money. If it does not, keep both and look into it before anything is signed.
23. **If it ends on chain and the binding fails:** the operator says `[alert] ... the app could not be told that the recovery is ...`, with the reason, and tells it again every minute. The money is in the Safe and its owner is the new passkey; what is missing is that the app lets it in. Keep both credentials, start no other recovery and do not release the record by hand. Another one is refused: by the Worker with `RECOVERY_UNBOUND` while it has the row that names this passkey, until 21 days after its prepare, and by the operator with `RECOVERY_PENDING` until it has told the app. By the reason: 404 with "No such API route", the Worker is older: deploy it. 401, the secret of the Worker and the one of the operator differ. 404 `RECOVERY_UNKNOWN`, no row of `guardian_recovery_challenges` names that owner for the account (so here only the operator refuses another recovery): a repair of one row, which is the owner's decision. Nothing else has to be done after any of the three: the next minute binds it.
24. Sign in with the new passkey. The session of the first one is gone, and it signs in no more. The positions are where they were and the engine goes on: the permission that the first passkey gave stays (RC-34). Then the money, signed by the new passkey: withdraw more than the account holds as USDC and in the vaults, so that the positions pay a part, stop, and withdraw a part of the rest, not all of it. `bun run e2e:all recovered` does these three on a fork of Base with the live operator.

    Then add a second signer, a passkey in another virtual authenticator, and **try it out of its browser before anything depends on it**: export it, import it in a clean browser, sign in with it there, and from there withdraw a little USDC. That is the approval that shows it signs. If any of it fails, the file stays: add another signer and try again.
25. To clean up, in this order, and only with that second signer tried:
    - Withdraw all the money that is left, and see on chain that the Safe has none.
    - Remove the file. **It is for good:** the account was created with a file, and after the removal it cannot set up another one through Mamoru. The second signer is then its only other way in.
    - See it on chain: `getGuardians(safe)` is empty and nothing waits in `getRecoveryRequest(safe)`.
    - Only then take the account out of `guardian_recovery`, and of that one only. The other two stay: `recovery_alert_banner` is what shows a waiting recovery to its owner, and `approve_any_passkey` is what lets the new passkey approve (an account whose first passkey is gone keeps it whatever the list says, so taking it off would not lock it, but nothing is won). `second_passkey_live` has to stay on: with it off the new passkey still signs in, and can approve nothing. Without a second signer the removal is refused, because the file is the only other way in.

## To stop it

The first passkey cancels from Home ("It wasn't me: cancel") or from Security ("Cancel recovery"), until T minus 2 hours. After T it still works only if nobody has finished the recovery yet, and the page can say `waiting` for some 20 minutes after somebody has. The page says that it was cancelled once that block is final, and the owners do not change.

A cancel ends a request that is on chain. One that was signed and never seen there is not over: **the first signature stays good** until the module's nonce is spent, also after the file asked again on another module and after its record is released. How it is kept, what the alerts say and how to end it: "What a file signed stays good" in [rpc-providers.md](process/rpc-providers.md).
