# 018: Scenarios

Fork scenarios on Base, Ethereum and Monad at pinned blocks unless a row says otherwise. On Monad the fork replays the
signer factory first. Test code is written in the tasks, not here.

## Fixture

One account, creation passkey K1. Home on Base with a V4 session. Variants: a V4 sibling on Ethereum, a V4 remote on
Monad, a design-C Safe on Monad. K2 is a second passkey. F is the recovery file. K3 is the passkey made in the recovery.
Balances are test USDC.

## Approving

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| RCS-01 | K2 is an owner, its proxy has code | K2 approves a withdrawal | it executes; the money is at the destination | RC-02, RC-03, RC-04 |
| RCS-02 | K2 is an owner, its proxy has no code | K2 approves | the proxy is created and the withdrawal executes | RC-05 |
| RCS-03 | the same on Monad without the factory | prepare | refused before any prompt, with its reason | RC-05 |
| RCS-04 | K1 and K2 are owners | each one signs every operation of RC-06 | all execute; none accepts only K1 | RC-06 |
| RCS-05 | K2 was removed on chain; D1 still has its row | K2 approves | refused by the operator from the chain's set | RC-03 |
| RCS-06 | a Worker that sends an unknown key with a valid assertion of that key | submit | refused; the relayer spends nothing | RC-03, RC-04 |
| RCS-07 | an assertion by K1 presented as K2's | submit | refused | RC-02, RC-04 |
| RCS-08 | an old client that sends no credential id | K1 approves | executes as today | RC-02 |
| RCS-09 | an activation armed with K2's approval | the operator restarts, then funds arrive | the stored approval is checked against K2 and used | RC-04, RC-06 |
| RCS-10 | K2 is an owner on Base and not yet on Ethereum | sign-in and the Security panel | K2 signs in; it does not count as a method | RC-07, RC-08 |
| RCS-11 | an account bound to K3 after a recovery | its context is rebuilt | the address is still the one K1 derives; K3 approves, K1 does not | RC-01, RC-03 |

## The file

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| RCS-20 | home, sibling and V4 remote | the file is set up | three Safes hold F with threshold 1; the prompt count matches what was said | RC-10, RC-11 |
| RCS-21 | the person leaves after the home | they come back | "1 of 3"; the home is not asked again; the file does not count | RC-10, RC-11 |
| RCS-22 | the sibling already has another guardian | set-up | shown, not overwritten, not counted | RC-12 |
| RCS-23 | the file exists; a sibling is set up later | money is about to move there | the sibling holds F first | RC-13 |
| RCS-24 | removal fails on Monad | removal | not reported as removed; it resumes | RC-14 |
| RCS-25 | an account with a home only, F added after creation | set-up ends | the uncovered networks are named | RC-15 |

## Recovery

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| RCS-30 | home only, K1 lost | F opens once, K3 is made, 7 days pass | K3 is the one owner, signs in and **withdraws** | RC-20, RC-31, RC-32 |
| RCS-31 | home, sibling, design-C Safe | the same | three requests from one opening; three Safes owned by K3; K3 approves on each | RC-20 to RC-24, RC-30, RC-31 |
| RCS-32 | home and V4 remote | the same | the home changes; owner-move brings the Monad money home with no approval | RC-35 |
| RCS-33 | F is guardian on the home and not on the sibling | start | nothing is sent on any network; the sibling is named | RC-22 |
| RCS-34 | the Monad provider fails after the Base send | the provider comes back | the kept request is sent without the file; the date is the later one | RC-23, RC-24 |
| RCS-35 | the text or one hash names another owner or another Safe | the browser signs or the Worker checks | refused | RC-20, RC-21 |
| RCS-36 | an address with no file, one with, and one that does not exist | the public routes are called without the file's proof | the same answer for the three | RC-25 |

## Cancel and finish

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| RCS-40 | three requests wait | the owner cancels on the home and stops there | nothing is finalized by Mamoru; two cancels are offered | RC-26, RC-27 |
| RCS-41 | the same | someone finalizes the sibling themselves | the state says so; an alert goes out; the account is not "recovered" | RC-27, RC-31 |
| RCS-42 | a request started straight on chain on Monad only | the watch runs | the banner shows it and its cancel works, with every flag off | RC-26 |
| RCS-43 | the home finalized, Ethereum fails to send | passes of the tick | it is retried; meanwhile K3 withdraws from the home and owner changes stay locked | RC-30, RC-32 |
| RCS-44 | a reorg drops the home's finalize | the tick runs | not bound until the finalized block shows K3 | RC-31 |
| RCS-45 | bound; K1 has an open session, a support link and an armed approval | K1 uses each | the session is refused, the link is spent, the approval is gone | RC-33 |
| RCS-46 | bound, the engine was running | K3 opens Home | the permission and its limits show; Stop by K3 works | RC-34, RC-06 |
| RCS-47 | bound | the Security panel | F is guardian on every Safe; a second signing method is asked for | RC-36 |
| RCS-48 | bound, no Safe on Ethereum, first set-up without F | the person looks for a deposit address there | none is offered, with the reason | RC-40, RC-41 |
| RCS-49 | the account was created with F in its set-up; no sibling yet; bound | a sibling is wanted | it is deployed, recovered with F and funded only after its own 7 days | RC-40 |
| RCS-50 | Mamoru is down | the static page runs with F and a funded wallet | the recovery starts and finishes on the three networks | RC-51 |
| RCS-51 | `guardian_recovery` off for the account | a recovery is asked for, and a request started elsewhere waits | nothing is relayed; the banner and the cancel still work | RC-50, RC-26 |

## People

- **RCS-60** iPhone Safari, Android Chrome and a desktop browser: file, password, new passkey and waiting screen, on a
  clean browser. Recorded in `results/`.
- **RCS-61** A real account of the team on beta, with money on two networks: the whole path, 7 days included.
