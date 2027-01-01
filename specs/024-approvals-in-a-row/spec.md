# 024: The approvals of a signer change, one after the other

Ticket: otto/mamoru#676 (milestone "Account recovery · two methods per account"). Builds on #675 (the steps on screen, and
going on when the panel is closed). Not #598 (one approval for every network, which needs a contract).
Status: draft, 31 Dec 2026. Server and panel built with this spec, on top of #675.

## Problem

An account with a Safe on more than one network approves a signer change once per network. Today each approval waits for the
network before it. Measured on beta on 31 Dec, one add on Base and Monad, 95 s from start to end, about 65 s of them waiting:

| Wait | Time |
|---|---|
| Prepare on Base | 2.5 s |
| Base, after its approval | 19.4 s |
| Prepare on Monad | 9.5 s |
| Monad, after its approval | 16.0 s |
| Two reads after everything was done | 12.1 s and 6.1 s |

Nothing on chain asks the person to wait. The approval on Monad signs a transaction that is known before Base has its own:
the same owner, at the nonce that Safe has now. Such a transaction uses that Safe's own owners, not Base's.

## What the person sees

1. Create the new passkey and confirm it (as today; whether the second stays is an open decision of the owner, below).
2. Approve on Base, then approve on Monad (and Ethereum), with no network wait between them. Each has its own button: a phone
   opens the passkey prompt only from a tap. Nothing is sent until the last one is signed, so a person who stops half way has
   changed nothing.
3. One wait for all of them, on a last line of its own ("Base and Monad confirm it"), in the list from the start. It can be left: the change goes on, and the panel shows where
   it is when it is opened again.

| One add on Base and Monad | Before | Now |
|---|---|---|
| Taps and passkey prompts | 4 | 4 |
| Waits between the first approval and the end | 3: Base, the approval on Monad getting ready, Monad | 1, after the last approval |
| Time from the approval on Base until Monad can be approved (beta, 31 Dec) | about 29 s | none |

A step that the person approved and that its network does not have yet has its mark in ink; it turns green when the network says
that it has it. The line never says that a network has an approval, or that the panel can be closed, on the word of the Worker's
own send: it says "Mamoru is sending it to Monad", and after a time "Mamoru is checking whether it reached Monad" (#675).

## Rules

- **AR-01.** The prepare of a signer change on Base also answers `next`: for each other Safe of the account, the same change
  on it. The Worker builds it with the shared functions (`addOwnerTx`, `removeOwnerTx`) from its own read of that Safe
  (owners and nonce, with the agreement of providers that every read of that Safe asks for). No operator is asked, no hold is
  taken, and a `next` that an operator writes in its own answer is never passed on.
- **AR-02.** Only a Safe that holds the home's set at that moment is in `next`. One that does not already refuses the change on
  Base (one owner change at a time, #508), and one that is not deployed is set up later with the new set.
- **AR-03.** Before it asks for an approval of `next`, the browser rebuilds the transaction and its hash, as it does for a
  prepare of today (`checkFollowPrepared`): the change is only the add of the new signer (threshold 1), or only the removal
  of the named one; a plain call from the Safe to itself, no value. On Ethereum the Safe is the home's address. On Monad the
  address comes from the Worker: the browser trusts it for that, as today.
- **AR-04.** The approvals of `next` go to the Worker inside the submit on Base. A list that is not what the app sends (another
  chain, one twice, a field missing) refuses the whole submit before anything is sent.
- **AR-05.** What goes to the operator of Base has nothing of `next`. No approval of `next` is stored in D1, logged or answered.
- **AR-06.** The approval of a network goes on only after the Worker itself read the change on Base and recorded it. It then
  takes the steps of an approval given at that moment, with their checks and their hold: `follow`, then `followSubmit`.
- **AR-07.** It goes on only when what `follow` prepares is the transaction that was signed (the same hash). When that Safe's
  nonce moved in between, it is not sent, and the person is asked for the new one with a plain line, not an error.
- **AR-08.** Base refuses, fails, or the Worker cannot read the change there: nothing of `next` is sent, and it ends with the
  request.
- **AR-09.** The whole chain (Base, the record, the other networks) is one promise given to `waitUntil` before the send, so a
  phone that locks while Base confirms does not cut it.
- **AR-10.** The runtime gives about 30 s after the person leaves. That may not be enough for two networks, so the browser keeps
  its own copy of the approvals of `next` and ends the change with the same two routes. On a phone this is a usual path, not
  a rare one. With no copy, it asks for that approval as today.
- **AR-11.** The browser's copy: it is sent only when the Worker's read has the change on Base; deleted when Base did not take
  it, when that network has it, before any other owner change is signed, on log out, and after 30 minutes. Its time and
  the record are looked at right before it goes: a page that slept past it, or whose copy another tab deleted, asks anew. What
  one tab deletes does not come back from another, except when two write in the same instant. One left like that can still go only
  within its 30 minutes, in a session of that account, while Base has that same change and that Safe has not moved: it does
  what the person approved and Base already did, and nothing else.
- **AR-12.** The answer of the submit on Base names the networks whose approval is on its way (`next: [143]`), so the panel shows
  them as confirming and does not ask for them again. `/backup-owner/networks` can say `behind` for them until their hold is
  `sent`.
- **AR-13.** The Worker and the browser may both send. `prepared` to `sent` is one atomic step on the hold, so it lands once. An
  approval of an earlier prepare of the same transaction is still known (#675).
- **AR-14.** Two prepares of the same change can cross: one reaches the operator first and its answer arrives last, so D1 keeps an
  id that the operator no longer has. The Worker closes this, and the operator does not change: when the operator says that it
  does not know the prepare (it says so before it sends anything), the Worker prepares the same transaction again and sends it
  with the approval that was given, one time and no more, and only if the hash is the one that was signed. The person is not
  asked again. When the operator does not have the prepare because it already sent it, its own lock refuses the second prepare or
  that Safe is already in step: the answer is `pending`, which the panel waits for, and nothing is sent twice.
- **AR-15.** The browser checks that what it is about to sign is the operation and the owner of the change on screen, when it gets
  `next` and right before each prompt, as #675 does for a prepare.
- **AR-16.** Asked for in a row: only what the passkey that just approved on Base can approve too (`credentialIds`). A network that
  needs another passkey is approved after Base, as before, so it cannot hold back the change on Base.
- **AR-17.** The approvals of one row expire together. Past that, also when the last prompt was open meanwhile, all of them are
  asked for again from Base (or from the step before it); one already signed is not used. A row that is left ends with it.
- **AR-18.** Once Base has the change the browser only looks (`/backup-owner/networks`) while the Worker may be sending: 25 s. Then
  it asks for what that network needs. The same transaction: it sends its copy, with no prompt, once by itself and
  then once for each tap of the person. Another one, or its copy refused:
  the copy is deleted, and the person is asked for the new approval with the reason beside it. Refused because the Worker began
  to send it a moment before (`BACKUP_NOT_NAMED`): the copy stays, and it is waited for. A network ends only when it is in step
  with a set on Base that has this change (`owners` of `/backup-owner/networks`): in step with a set from before it is not the end.
  A list that leaves out a network of the run, or could not read it, does not end it either, also after a reload: that one is asked, and only its own
  answer (it has the change, or it has no Safe) takes it off.
- **AR-19.** A send of the Worker that the operator does not answer keeps the hold as `sent`, is in the log as not answered, and is
  not sent again while the operator may have it (#675, FOLLOW_AGAIN_MS).
- **AR-20.** An approval that was given keeps its tick: black once given, green once its network has the change. Its line is of now
  again only when that network needs another approval, with the reason. While nothing is asked, what goes on (or did not
  confirm yet) is said on the last line, which is done only when every network has the change.

## Threats

- **An approval that was signed and not used.** It stays good until that Safe's nonce moves, for whoever has it. It can do one
  thing: on that Safe, the change the person saw and approved (add that signer, or remove that one). It moves no funds, works on
  no other Safe or network, and cannot name another owner. Where it can be: the memory of the Worker during the request, and
  the browser's copy (AR-11). The case that matters: Base refused the add, the person gave up on that passkey, and somebody
  who later gets both the copy and that passkey adds it on Monad. AR-11 deletes the copy at that moment. The next owner
  change on that Safe spends the nonce and ends it for good.
- **An operator that is not honest.** Base's never sees an approval of `next`. Another network's sees it only after Base has the
  change, as today. No operator says the nonce that is signed: the Worker reads it (the hole of #670 is not opened here).
- **A Base answer that lies.** The operator's word sends nothing: AR-06 asks for the Worker's own read.
- **Two sends at once.** AR-13.

## Open decision (the owner's)

"Confirm the new passkey" as a step of its own. Without it an add asks three times, not four. The cost: a passkey that cannot
sign is found on its first use. This spec does not change it.

## Scenarios

| | Scenario | Test |
|---|---|---|
| S1 | The prepare on Base names the change on every other Safe at its own nonce, asks no operator and takes no hold | `backup-owner-follow.test.ts` #676 |
| S2 | Approved in a row on three networks: each has the change, with no other approval; nothing of it at Base's operator or in a log | same |
| S3 | Base refuses, or says done and the Worker does not read it there: nothing is sent to the others | same |
| S4 | The person leaves while Base confirms: it ends by itself | same |
| S5 | The other Safe moved in between: not sent, and the one it needs now can be approved | same |
| S6 | The Worker and the browser send at once: it lands once | same |
| S7 | A list that is not what the app sends: nothing is sent, not even on Base. An app from before sends none and works as before | same |
| S8 | A removal goes the same way | `signer-remove.test.ts` #676 |
| S9 | Two prepares cross: sent with the approval given, once; when it keeps crossing, the refusal is the answer and it can be approved again. Already sent: waited for, not sent twice | both files, #676 |
| S10 | The panel: the prompts with no network wait between them, one wait for all; closed prompt, expiry, another passkey, refused on Base | `signer-run.test.ts` #676, `signer-steps.pw.ts` #676 |
| S11 | The phone closed while Base confirms, and the Worker cut: the page comes back and ends it with no prompt; nothing given is left in the browser | same |
| S12 | That Safe moved in between, or the copy is refused: a new approval with its reason, and the old one is not used again | same |
| S13 | The Worker sends and the operator does not answer: `sent`, `pending` for whoever asks, never said to have arrived, not sent twice | `backup-owner-follow.test.ts`, `signer-run.test.ts` #676 |
| S14 | What comes in `next` is checked against the change on screen, when it comes and before each prompt | `account-security.test.tsx` #676 |

## Tasks

- T1. Server: `next` in both prepares and both submits, S1 to S9.
- T2. Panel: the approvals in a row, the one wait, the browser's copy, S10 to S14.
- T3. Measure on beta: the time between the prompts, and from the last prompt to the end, against the table above.
