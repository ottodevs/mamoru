# Runbook: the first recovery on beta

For the coordinator (otto/mamoru#613). One account on beta, made for this, goes through a whole recovery with its recovery file, the wait included, before the flag is on for anybody else: first a rehearsal that is cancelled, then the real one. Nothing of it was run when this was written. No address, key, password or name of the run goes in this repository or in a ticket.

It needs the start of a recovery (acba6d570) on both operators, and that and its follow-up (the change that added this file) on the beta Worker.

**What production runs is a check, not a fact.** On 30 December 2026 (e86049b) it had no recovery routes, so nothing there touched the rows of this run. While the run lasts, before any release of app, look that the commit that goes out has the start in it: `git merge-base --is-ancestor acba6d570 <commit>` exits 0. One cut from an older `main` could bring older routes and an older sweep to the database that both share: hold it until the run ends.

## Before

1. Deploy the operators first, then the beta Worker. At its start the Base operator must not print `recoveries cannot finish`: it needs two independent providers in `MAMORU_RPC_TRUSTED` that `MAMORU_RPC_OPERATORS` names, and `MAMORU_L1_RPC_URL`. Without them every start is refused, and the page only says that Mamoru cannot recover the account now: the reason is in the operator's log (`a recovery was asked for and refused`).
2. The beta Worker needs two https addresses in `BASE_RPC_URLS`. With one, every challenge answers `CHAIN_UNREADABLE`.
3. The relayer can pay on Base: in the metrics of the Base operator, `relayers` with role `operator` and chain 8453 says `low: false`. It pays the start, the cancel and the end.
4. The binding answers. The operator tells the Worker of `MAMORU_SETTINGS_URL` how a recovery ended, which is beta in both operators (read on 30 December 2026), so it does not wait for any deploy of app. Two things to **see**, with nothing on chain:
   - A settings pull that worked since the last deploy of either side. In the metrics of the Base operator, `settings` has `source: "d1"`, `lastError: null` and a `lastPullAt` of the last minutes. The operator signs the pull and checks the answer with the same secret, so this shows that the address and the secret are right. A log without `[settings] pull refused or failed` shows nothing by itself.
   - An unsigned `POST /api/internal/recovery-state` with `{}` to beta answers **401**: the route is there. It says nothing of the secret. A 404 is an older Worker.

   Both again on day 6.
5. Create the account on beta with a virtual authenticator, and keep its credential with its private key (`WebAuthn.getCredentials`), outside the repository. **One passkey and no second signer.** A recovery leaves the new passkey as the only owner, so a signer added before is gone after it. Add one after the recovery: it is what lets the file be removed then.
6. Put its Safe on chain: a small deposit of USDC on Base, and a withdrawal of a part of it. The withdrawal creates the Safe. **Leave a little USDC**, for step 24. Do not start the investing and do not move anything from Ethereum: either can give the account a second Safe, and then it is refused.
7. Name the account by its key in `approve_any_passkey`, `recovery_alert_banner` and `guardian_recovery`, one by one, in that order. `second_passkey_live` is on already. Never `beta`: anybody can sign up there.

## The credentials

The browser of a virtual authenticator forgets it when it closes. Export each credential after **each** use, with the value of `mamoru.recovery` of the page's `localStorage` beside a new one. The counter: a sign-in (and a change of strategy, and the support link) is refused when the counter of the assertion is not higher than the last one Mamoru saw for that passkey, unless both are 0; the refusal is a 401 with `signature counter did not increase` in the Worker's log. An old export signs with an old counter, so it is refused there. It is not lost: import it with a higher `signCount`. An approval, a cancel and the recovery itself do not look at the counter.

**To try a credential from its import, with nothing sent** (steps 10 and 14): on `https://beta.mamoru.lol`, in the browser it was imported to, in the console:

```js
const id = '<credentialId of the export>'.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const c = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: location.hostname, userVerification: 'required', allowCredentials: [{ type: 'public-key', id: Uint8Array.from(atob(id.replaceAll('-', '+').replaceAll('_', '/')), (x) => x.charCodeAt(0)) }] } })
;[c.id === id, c.response.signature.byteLength > 0]
```

It worked when the answer is `[true, true]`. A `NotAllowedError` means that this browser does not have it: do not go on. Do not try it with a sign-in: Mamoru does not know the new passkey until the recovery ends, so a sign-in with it is refused and says nothing.

## After each start

If the page does not say until when it waits, the run is not left there.

- **"Sending the request"**: wait, it is settled within half an hour.
- **"The answer was lost", "Not confirmed" or "Not found"**: the request may be on its way, and what was signed can land on any later day and start its own 7 days then. In the browser that has it (or in one with the credential and `mamoru.recovery` imported) open `https://beta.mamoru.lol/#recover`, "See your recovery", "Ask for it again", with the same file and **the same passkey**, until it says that it waits.
- **"Your first request is still on its way"** when it is asked for again: the operator answers `RECOVERY_PENDING` to that same passkey too while the first transaction is pending somewhere, and it said that this attempt is the one. Wait a few minutes and ask again.
- **"A recovery of this account already waits, and it may be with another passkey"**: Mamoru did not say that it is this one. Do not take it for granted. Read `getRecoveryRequest(safe)` on the module: if its new owner is not the signer of this passkey, somebody else has the file. Cancel it with the first passkey, and stop the run.
- **Never make another passkey** while the first request can still land: only the first one is accepted for it, and another gets `RECOVERY_PENDING`. The one exception is a definitive refusal: the page gives its reason, does not say that a request can still arrive, and after a reload it has no "See your recovery" that was not there before. That attempt never happens, and another try, with this passkey or with a new one, is a new start.

## Day 0, the rehearsal

8. In Security, set up the recovery file, download it, keep it with its password, and approve with the passkey. If the panel says that the file is not offered, stop: the account's policy has a part on another network. Read the module on chain: `getGuardians(safe)` is the file's address, `threshold(safe)` is 1.
9. **The first passkey, out of its browser.** Export it, import it in a clean browser and sign in with it at `beta.mamoru.lol`. Home opens there. Keep that browser: the cancel is made from it. Export it again.
10. In another browser with no session and a new virtual authenticator, open `https://beta.mamoru.lol/#recover`, "I already have an account", "Recover your account". Give the address, the file and its password, and create the passkey, until the page says "Your new passkey is saved". **Stop there.** Export the new credential, import it in another clean browser, and try it there from the console, as *The credentials* says.
11. Only if both credentials worked from their import, press "Start". (If the new one did not, close the page and do step 10 again: nothing was sent.) Then *After each start*. Write down the time shown: it is this one's **T**. Leave this page open.
12. In the browser of step 9, Home shows the notice with its button. **Cancel there.** The page of step 10 says "Stopped" only once the block of the cancel is final, about 20 minutes. Wait until it does, and until `getRecoveryRequest(safe)` on the module is empty.

    **Once it says "Stopped", close that page**, and do not ask for that recovery again from anywhere. Opened later in the same browser it still says "Stopped", because the page saw the end and kept it. A copy that did not see it (the credential and `mamoru.recovery` in another browser) says "Not found" and that it may still arrive: it cannot, the cancel used its nonce. After day 7 both say "Other signers" with "Contact support": the account has the signer of the real one.

    **If the cancel fails, this one is the real recovery.** Do not start another. Keep both credentials and go on from step 15 with its T: all that follows applies to it. Try the cancel again until T minus 2 hours. **If one lands after all, the recovery has stopped:** leave the steps from 15 on, and come back to the checks of this step ("Stopped" on the page, nothing in `getRecoveryRequest(safe)`). Only then is step 13 next.

## Day 0, the real one

13. It can start as soon as the page of step 10 says "Stopped", the same day: with the cancel final the operator drops its record and its lock, and the Worker does not count a recovery whose passkey is not an owner. Before that it is refused, `RECOVERY_PENDING`. The operator's test shows that a second one is **prepared** then, not that it is sent: this start is the first time that happens.
14. In a clean browser with a new virtual authenticator, step 10 again with a new passkey: made, exported, imported in a clean browser and tried **before** "Start". Then start, and *After each start*. If it says that a recovery already waits with another passkey, step 13 was not true yet: nothing was sent, so wait and press it again.
15. Look at: the page says until when; `getRecoveryRequest(safe)` has the new owner and the same time; the operator printed `recovery requested by the recovery file`; the ops channel got its alert; Home, with the first passkey, shows the notice. Write down the time shown, **T**. The last hour to cancel is **T minus 2 hours**: a cancel needs a passkey, a send and a block, and this leaves time to try twice.
16. In a third browser, try once each, and expect a refusal with nothing sent: the same file and account with another new passkey (`RECOVERY_PENDING`); another account's address with this file (Mamoru cannot recover this account with a file now).

## Each day until it ends

17. The page, opened again: `waiting`, the same time as on day 0. Home with the first passkey: the notice is still there. The operator: no line of `[guardian-recovery]` that says `not read` pass after pass, no `[alert]` on this account. On chain: the same request. If a deploy happened, look again right after it.
18. The flags still name the account. `guardian_recovery` off means that Mamoru's operator does not finish it (RC-50); on again, it does at the next pass. **It is not a stop:** from T on anybody can finish it on chain.
19. Day 6: steps 3 and 4 again, and decide. This is the day to cancel, if it has to be.

## Day 7

20. Nobody has to do anything. The Base operator finishes it within a minute or two of T. It needs what steps 1 and 3 say, the three flags, no Safe of the account on another network, and Ethereum readable at a final block.
21. Do not deploy an operator from T until the page says that the account is recovered (about 20 minutes). A finalize that is on its way survives a restart; this is only so that the run says one thing at a time.
22. Look at: the operator says `recovery finalized`, once that block is final `recovery ... complete`, and then `the app was told`; on chain the owner is the signer of the new passkey, alone, with threshold 1, and the file is still a guardian. The page goes from waiting to recovered only after that.
23. **If it ends on chain and the binding fails:** the operator says `[alert] ... the app could not be told that the recovery is ...`, with the reason, and tells it again every minute. The money is in the Safe and its owner is the new passkey; what is missing is that the app lets it in. Keep both credentials, start no other recovery and do not release the record by hand. Another one is refused: by the Worker with `RECOVERY_UNBOUND` while it has the row that names this passkey, until 21 days after its prepare, and by the operator with `RECOVERY_PENDING` until it has told the app. By the reason: 404 with "No such API route", the Worker is older: deploy it. 401, the secret of the Worker and the one of the operator differ. 404 `RECOVERY_UNKNOWN`, no row of `guardian_recovery_challenges` names that owner for the account (so here only the operator refuses another recovery): a repair of one row, which is the owner's decision. Nothing else has to be done after any of the three: the next minute binds it.
24. Sign in with the new passkey. The session of the first one is gone, and it signs in no more. Withdraw a part of the USDC that step 6 left: that is the new passkey approving. Then add a signer.
25. To clean up: with the second signer in, remove the file, then take the account out of `guardian_recovery`, and of that one only. The other two stay: `recovery_alert_banner` is what shows a waiting recovery to its owner, and `approve_any_passkey` is what lets the new passkey approve (an account whose first passkey is gone keeps it whatever the list says, so taking it off would not lock it, but nothing is won). `second_passkey_live` has to stay on: with it off the new passkey still signs in, and can approve nothing. Without a second signer the removal is refused, because the file is the only other way in.

## To stop it

The first passkey cancels from Home, until T minus 2 hours. After T it still works only if nobody has finished the recovery yet, and the page can say `waiting` for some 20 minutes after somebody has. The page says that it was cancelled once that block is final, and the owners do not change.
