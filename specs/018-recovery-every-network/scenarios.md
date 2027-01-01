# 018: Scenarios

Fork scenarios on Base, Ethereum and Monad at pinned blocks unless a row says otherwise. On Monad the fork replays the
signer factory first, except RCS-03, which clears its code. Test code is written in the tasks, not here.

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
| RCS-11 | a Safe whose one owner is K3's proxy | the account's context is rebuilt | the address is still the one K1 derives; K3 approves, K1 does not | RC-01, RC-03 |
| RCS-12 | K1 removed K2 through Mamoru, and Mamoru saw it land; K2 has an open session | K2 uses the session, then signs in | both refused, with the answer and the work of an unknown credential | RC-09 |
| RCS-13 | one credential is a second passkey of an account and named by another | it signs in | refused for both | RC-09 |
| RCS-15 | an account that added K2 as an owner, and the same one after K1 was removed; one provider answers, or none | K1 and K2 sign in, K1 removed too; so does an unknown credential, and someone with K1's credential id and a wrong assertion | "try again" for K1 and K2, removed or not; the same refusal for the other two | RC-09 |
| RCS-62 | the providers differ about a home and no two agree | its owner signs in; so does a removed K1 that none of them lists; someone sends the owner's credential id with a wrong assertion; an unknown one signs in | "try again" for the owner; the same refusal for the other three | RC-09 |
| RCS-63 | K1 has an open session and is removed outside Mamoru, or Mamoru never got the answer of its removal | K2 signs in or opens the Security panel; or nobody does, and K1's session is a day old | K1's session ends then | RC-09 |
| RCS-72 | Mamoru has no record of a change of the account's signers; no provider answers, or one never does | K1 signs in, opens a support link, or comes back with a session that is a day old | it is in, and a sign-in waits for no provider; the session is renewed | RC-09 |
| RCS-73 | the same account | an owner is added or removed, or a recovery names its new passkey; or one of these is seen on chain | from then on the chain decides who signs in, also once the owners are again the ones it was created with | RC-09 |
| RCS-74 | the same account, and K1 is removed outside Mamoru | K1 signs in, and signs in again | the first time it is in; its owners are read right after, its sessions end, and it signs in no more. While no provider answers, its session goes on, and its first renewal after that ends it | RC-09 |
| RCS-16 | K1 was replaced by a recovery and is added again | K1 approves | its proxy signs; it executes | RC-03 |
| RCS-14 | K1 and K2 sign in one after the other, each with its own counter | several times | neither is refused for the other's counter | RC-09 |

## The file

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| RCS-20 | home, sibling and V4 remote | the file is set up | three Safes hold F with threshold 1; the prompt count matches what was said | RC-10, RC-11 |
| RCS-21 | the person leaves after the home | they come back | "1 of 3"; the home is not asked again; the file does not count | RC-10, RC-11 |
| RCS-22 | the sibling already has another guardian | set-up | shown, not overwritten, not counted; the home takes no file until that one is gone | RC-11, RC-12 |
| RCS-23 | the file exists; a sibling is set up later | money is about to move there | the sibling holds F first | RC-13 |
| RCS-24 | removal fails on Monad | removal | not reported as removed; it resumes | RC-14 |
| RCS-26 | an account with a remote named at creation, F on the home only | the Security panel | "1 of 2"; F does not count | RC-10 |
| RCS-27 | an account that can recover on Base today | it asks for a second network before E ships | the network is not added; the recovery still works | RC-13 |
| RCS-28 | F was on a Safe of the account and was removed, or its module was turned off, through Mamoru or not, also when nobody had read it there | the same F is set up | refused, whether or not it is known to have signed anything; a new file is asked for | RC-14 |
| RCS-29 | F is the file of the creation and was removed from the home; no Safe on another network yet | Mamoru would make one there | not offered, also when F was taken off outside Mamoru: its set-up would put F back | RC-14 |
| RCS-25 | an account with a home only, F added after creation | set-up ends | the uncovered networks are named | RC-15 |

## Recovery

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| RCS-30 | home only, K1 lost | F opens once, K3 is made, 7 days pass | K3 is the one owner, signs in and **withdraws** | RC-31, RC-32 |
| RCS-31 | home, sibling, design-C Safe | the same | three requests from one opening; three Safes owned by K3; K3 approves on each | RC-20 to RC-24, RC-30 to RC-32 |
| RCS-32 | home and V4 remote | the same | one request, on the home; owner-move brings the Monad money home with no approval; the account is bound without waiting for it | RC-22, RC-35 |
| RCS-33 | F is guardian on the home and not on the sibling | start | nothing is sent on any network; the sibling is named. The person leaves it out by name: the home starts, and it ends split | RC-21, RC-22, RC-31 |
| RCS-34 | the Monad provider fails after the Base send | the provider comes back | the kept request is sent without the file; the date is the later one | RC-23, RC-24 |
| RCS-35 | the text or one hash names another owner or another Safe | the browser is asked to sign | the browser refuses; it signs only what it built | RC-21 |
| RCS-36 | an address with no file, one with, and one that does not exist | the public routes are called with no proof, and with a valid proof by a random key | the same answer in the six cases | RC-25 |
| RCS-37 | a third party deploys a Safe at the account's address on Ethereum, before the start and during the wait | the recovery runs | it starts, finishes and binds; that Safe is reported | RC-10, RC-22, RC-31 |
| RCS-38 | a Worker that leaves the Monad Safe out of the text, or names it as left out while it holds F, and never calls the Monad operator | submit | the Base operator refuses and nothing is sent | RC-22 |
| RCS-39 | the Monad operator cannot store its request | submit | nothing is sent, also when the message to drop is lost. When the message to send is lost, or the Monad operator is down for an hour, the home waits and both go out when it answers | RC-23 |

## Cancel and finish

| Id | Given | When | Then | Accepts |
|---|---|---|---|---|
| RCS-40 | three requests wait | the owner cancels on the home and stops there | nothing is finalized by Mamoru; two cancels are offered | RC-26, RC-27 |
| RCS-41 | the same | someone finalizes the sibling themselves | the state says so; an alert goes out; the account is not "recovered" | RC-27, RC-31 |
| RCS-42 | a request started straight on chain on Monad only; K1 is lost, K2 is an owner | the watch runs | the banner shows it and K2 signs in and cancels it, with `approve_any_passkey` and `guardian_recovery` off | RC-26, RC-50 |
| RCS-43 | the home finalized, Ethereum fails to send | passes of the tick | it is retried; meanwhile K3 withdraws and stops on the home and owner changes stay locked | RC-30, RC-32, RC-34 |
| RCS-52 | a cancel lands on Monad and its message to Base is lost | the wait ends | the home is not finalized: the read of Monad shows it | RC-27, RC-30 |
| RCS-53 | the home finalized; K2 cancels on Ethereum | passes of the tick | Monad still finalizes; the account is split and the lock released; Ethereum is recovered alone to the home's owners, two of them if K2 was added since | RC-27, RC-31, RC-32, RC-37 |
| RCS-54 | the Monad request never landed; the owner cancels on Base | the owner closes it | one transaction moves the nonce on Monad; the kept request is deleted; the lock is free | RC-28 |
| RCS-55 | the owner cancels and adds a signer within one pass of the tick | the tick runs | cancelled, not `taken`; the lock is free | RC-38 |
| RCS-57 | the Monad request never landed and F is removed there | the tick runs, then a new file is set up | the kept request is deleted, the lock is free, the new file goes in and the old one is refused | RC-14, RC-28 |
| RCS-58 | F is removed on Monad before its request is sent; the home's waits | passes of the tick, then someone finalizes the home from the static page | the attempt ends, the home's cancel is offered and only the home stays locked; Mamoru finalizes nothing; after the finalize the home is ready, Monad is left behind and the account is split | RC-27, RC-31 |
| RCS-59 | a Worker that names another owner while Ethereum is recovered alone | the browser is asked to sign | refused | RC-37 |
| RCS-75 | a Worker that names a later nonce, a module that is off or a Safe where F is no guardian, on any network; or no two of the three nodes that the browser asks say the same of a Safe that the file is to sign for, or not in time; or a Safe is named as left out for a reason that two of them say is not so; or the nonce moves between two answers of a node, or while the person is asked about a Safe that stays behind | the browser is asked to sign, for every Safe or for one alone | no request of the module is signed and none is sent, and the passkey is kept. For every Safe and for one alone the Worker has had the proof of the file by then, which asks for nothing | RC-20, RC-22, RC-37 |
| RCS-77 | no two of the nodes of a network say the same of a Safe that is left out there, before the question or while it is read | start | the person is told that it could not be checked and that it stays behind, once for each such Safe; if they go on, the home is recovered without it | RC-22 |
| RCS-78 | a node that the page asks is down, does not let the page read it, is ten minutes behind, or is wrong about a state that is known, in two of the last three passes; or the nodes of a network fail by turns, and fewer than two were well in two of the last three; then they are well | the operator of the home asks them, while somebody can recover there | one alert that names the node, the network, why, and how many of the three are left, and one of the network that says that no recovery starts there; one more of each when it was well twice in a row; no Safe of a person is asked about, and nothing of an account changes | RC-20 |
| RCS-76 | the sibling or the Monad Safe has F and a guardian that Mamoru did not add, or asks for two of them, or has two recovery modules on and F on one; that guardian has a request waiting there | start | the person is asked about that Safe, whatever it holds; it is left out by name and the home is recovered without it; with such a guardian at home nothing starts | RC-22 |
| RCS-56 | the owners after the wait are not the ones asked for, and none is a signer of the account | the tick runs | shown as held by others; an alert goes out; with the signed nonce unspent the record still follows its request | RC-38 |
| RCS-44 | a reorg drops the home's finalize | the tick runs | neither home ready nor bound until the block that showed K3 is final; K1 still signs in | RC-31, RC-33 |
| RCS-67 | the home shows K3 in a block that is not final; the node keeps no state that old; K3 adds a signer before it is final | the tick runs until finality | recovered all the same, told with that block; no state of an old block was asked for | RC-31, RC-33 |
| RCS-68 | T3, one Safe in the records; a Safe with K1 at the account's address on Ethereum, or that address not readable | a recovery is asked for; one that ran is final | not offered; home ready and locked, not bound, until that Safe is not there or shows K3 alone | RC-31, RC-32 |
| RCS-69 | bound, and the Worker does not answer | a second recovery is asked for; ops releases the record | refused, as any owner change; refused unless forced | RC-32, RC-33 |
| RCS-70 | F's request on module A is in doubt; the account has module B on now | F asks again on B; or ops releases the record; then F is set up on A from the app | A's request stays on record until two providers have its nonce spent; the set-up of F there is refused and a new file goes in | RC-14, RC-28 |
| RCS-71 | the same, and A is turned on with F outside the app | the watch runs | one alert that says it can start; none while A is off or without F, and none once the nonce is spent | RC-28 |
| RCS-45 | home ready, K3 has not signed in yet; K1 has an open session, a support link and an armed approval; or K1 is signing in as it lands | K1 uses each | the session is refused, also the one just opened, the link is spent, the approval is gone | RC-33 |
| RCS-46 | home ready, the engine was running | K3 opens Home | the permission and its limits show; Stop by K3 works | RC-34, RC-06 |
| RCS-47 | bound | the Security panel | F is guardian on every Safe; a second signing method is asked for | RC-36 |
| RCS-48 | bound, no Safe on Ethereum, first set-up without F | the person looks for a deposit address there | none is offered, with the reason | RC-40, RC-41 |
| RCS-49 | the account was created with F in its set-up; no sibling yet; bound | a sibling is wanted | it is deployed, recovered alone with F to K3 and funded only after its own 7 days | RC-37, RC-40 |
| RCS-65 | the home was recovered to K3; money at the account's address on Ethereum, no Safe there; K1 signed a move before the recovery ended | K1 and K3 ask for a move, a conversion or the set-up; K1's signed move is submitted; then the same with `approve_any_passkey` off, with the record of the recovery gone or the owner changed outside Mamoru, and with the home not read | refused each time before a prompt and before a send, nothing created there; with the home not read, "try again" | RC-40, RC-41, RC-03 |
| RCS-66 | the home was recovered to K3; the policy has a share on Monad and no Safe there, or one approved before and not created | K3 starts; the operator's timer runs | the start commits to no Safe there and says why; the Monad operator is asked for none | RC-40 |
| RCS-50 | Mamoru is down | the static page runs with F and a funded wallet | the recovery starts and finishes on the three networks, V4 remote included; Mamoru comes back, K3 is linked and approves. On another account K2, one owner of two, asks to be linked: refused | RC-51 |
| RCS-51 | `guardian_recovery` goes off with an attempt open | a new recovery is asked for, and the owner cancels | nothing new is relayed; the cancel works, stops the other networks and the kept requests are deleted | RC-50, RC-26, RC-23 |

## People

- **RCS-60** iPhone Safari, Android Chrome and a desktop browser: file, new passkey, password and waiting screen, on a
  clean browser. Recorded in `results/`.
- **RCS-61** A real account of the team on beta, with money on two networks: the whole path, 7 days included.
