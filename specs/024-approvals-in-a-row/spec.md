# 024: The approvals of a signer change, one after the other

Ticket: otto/mamoru#676 (milestone "Account recovery · two methods per account"). Builds on #675 (the steps on screen, and
going on when the panel is closed). Not #598 (one approval for every network, which needs a contract).
Status: draft, 31 Dec 2026. Server side built with this spec; the panel comes after #675 is on main.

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
2. Approve on Base, then approve on Monad (and Ethereum), with no network wait between them.
3. One wait for all of them. It can be left: the change goes on, and the panel shows where it is when it is opened again.

## Rules

- **AR-01.** The prepare of a signer change on Base also answers `next`: for each other Safe of the account, the same change
  on it. The Worker builds it with the shared functions (`addOwnerTx`, `removeOwnerTx`) from its own read of that Safe
  (owners and nonce, two providers that agree). No operator is asked and no hold is taken.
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
  it, when that network has it, before any other owner change is signed, and after 30 minutes.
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
| S10 | The panel: two prompts with no network wait between them, one wait for all, and the copy's life (AR-10, AR-11) | with the panel |

## Tasks

- T1. Server: `next` in both prepares and both submits, S1 to S9.
- T2. Panel, after #675 is on main: the approvals in a row, the one wait, the browser's copy, S10.
- T3. Measure on beta: the time between the prompts, and from the last prompt to the end, against the table above.
