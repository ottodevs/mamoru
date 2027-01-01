# 018: Recovery on every network, with a passkey that can approve

Ticket: otto/mamoru#613 (milestone "Account recovery · two methods per account"). Related: #497 (sign-in and signing
with the recovery file), #512 (recovery file as a guardian with a 7-day delay), #496 (second passkey), #494 and #508
(owner set on every chain, owner-move of V4 remotes), #498 (audit gate), #592 (open findings of the Security panel),
spec 017 (one approval per owner operation; this is its finding 2).
Status: draft r8, 23 Dec 2026 (r1 to r4 reviewed by two models of different families, both asked for changes each time).

Files: this spec, [`plan.md`](plan.md), [`threats.md`](threats.md), [`scenarios.md`](scenarios.md),
[`tasks.md`](tasks.md).

## Problem

A person who lost the passkey opens the recovery file, waits 7 days and gets a new passkey as owner. Read in code at
origin/main `f5140738`, that path does not give the account back:

1. **The new passkey signs in and cannot approve.** The owner a recovery installs is the new passkey's
   `SafeWebAuthnSignerProxy`. `browserOwnerSignature` (`packages/account/live/index.ts:404`) builds every approval as a
   signature of `SafeWebAuthnSharedSigner`, and every operator check verifies the passkey the account was created with.
   No withdrawal, no stop, no owner change. `packages/account/passkey-owner` already builds the right bytes; no route
   uses them.
2. **A second passkey has the same limit, and does not sign in either.** The panel says so ("Mamoru cannot approve with
   it yet"). Sign-in looks for the creation passkey or a recovered one (`api/auth/routes.ts:64-68`).
3. **Two half bindings.** The Worker binds the new passkey at its first sign-in, from one read of the home at `latest`:
   before finality, and whatever the other Safes show (`recovery/binding.ts`). Until that sign-in the lost passkey
   still opens sessions. The operator marks its record `done` and keeps the owner-set lock; nothing releases it, nor a
   record that ends `taken`.
4. **Only accounts with one Safe, on Base, are offered it.** `recoveryGate` refuses any account with a remote, a
   sibling or a policy bucket on another network. `guardianGate` refuses the set-up of the file on them, but does not
   look at a remote named at creation, so such an account can hold a file that counts as a method and cannot start a
   recovery. The cancel is Base only.
5. **Monad has no signer factory.** `SafeWebAuthnSignerFactory` has no code there, so a recovered passkey could own a
   Safe on Monad and not sign for it.
6. **There is no screen to start it** (#497, review finding 1).
7. **A removed creation passkey still signs in.** Sign-in asks whether a recovery replaced it, never whether it is
   still an owner. Removing a signer ends no session.

Every Safe has its own guardian list, nonce, request, wait and finalize. What is shared is the file (one key, the same
guardian address) and the new owner (the proxy has the same address on every chain).

## Decision

**One sentence:** the person opens the file once, and Mamoru recovers every Safe of the account to the same new passkey,
which can then do everything the first passkey did.

- **No new contract.** The deployed recovery module and the signer factory are enough.
- **One opening of the file signs for every network.** The file is a local key: it signs one request per Safe in the
  same step, with no extra prompt. Spec 017's module is not needed for this.
- **Three states.** *Home ready*: the home shows the new passkey, which signs in and approves there. *Bound*: every
  Safe of the attempt shows it. *Split*: some Safe was left behind and is recovered on its own. The last two release
  the lock. One result and one date for the person, per-network detail beside it.
- **Creation keys and approving signers are two things.** The passkey an account was created with derives its address
  for ever. Who can approve is read from the chain.
- **The first two tasks help everyone, not only recoveries:** a second passkey starts to sign in and approve.

### Prompts

| Operation | Today | This spec | With spec 017 |
|---|---|---|---|
| Set up the file | 1, one-Safe accounts only | 1 per Safe | 1 |
| Start a recovery | 1 opening of the file, one-Safe accounts only | 1 opening of the file (1 signature per Safe when a wallet holds it), plus the new passkey | same |
| Cancel a recovery | 1, Base only | 1 per Safe with a request waiting | 1 |
| Finish a recovery | 0 | 0 | 0 |

## Requirements

### A passkey that can approve

- **RC-01** The account context names the creation passkey and the approving signer separately. The creation passkey
  derives the address and never changes; nothing replaces it after a recovery.
- **RC-02** An approval names the credential that made it. The Worker resolves it to a key of that account: the
  creation passkey, a second passkey, or the new passkey of a recovery whose home is ready. Any other credential is
  refused before the operator is called. Whether that key can approve on a given Safe is RC-03, per Safe.
- **RC-03** The operator derives the owner address from the key itself and reads the Safe's owners from the chain. For
  the creation passkey it is the shared signer when the Safe has it as owner, otherwise its proxy (it can be added
  again after a recovery); for any other key, the proxy. It refuses a key whose owner is not in the set. It knows the
  creation key from its own record of the account, and never takes the owner address or its kind from the Worker.
- **RC-04** Before the relayer spends gas, the signature is checked off chain against that key and that hash, and the
  whole call is simulated.
- **RC-05** On a chain where the proxy has no code, the relayer creates it before or with the approval. Where the
  factory has no code, the operation is refused with its reason before any prompt.
- **RC-06** Every owner operation accepts every approving signer: withdraw, start, stop, add and remove a signer, set
  up and remove the file, cancel a recovery, bring money home, convert. There is no path left that accepts only the
  creation passkey. One signer is not removed yet, whoever approves: the creation passkey. A Safe of the account that is
  not created yet has it as an owner by its address, so it would be back there; T4 and T5 lift this.
- **RC-07** The passkey prompt asks only for credentials that can approve on that Safe now. The app gets them per
  network and Safe, not as one list for the account.
- **RC-08** A passkey signs in when it is an owner of the home. It counts as a signing method once RC-02 to RC-06 hold
  on every Safe of the account, and not before.
- **RC-09** Sign-in reads the home's owners, for the creation passkey too, when Mamoru has a record that they changed or
  that a change was asked for: an owner added or removed, a recovery, or owners it saw change on chain. Such a record is
  written before Mamoru relays the transaction, and with the switch on, once a change was made at least one record of it stays.
  Every other account has its creation owners as far as Mamoru knows, and signs in as before the switch: who never changed a
  signer or used a recovery never waits for a provider to sign in (otto/mamoru#660). Its owners are read once it is in, and an
  owner that is gone leaves a record there and ends the account's sessions. A support link follows the same rule.
  *Accepted:* an owner removed outside Mamoru, on an account with no record, signs in once more, or for as long as the
  owners cannot be read. An owner that is still one is signed out once with it, and signs in again; a support link that was
  used for that is spent. A session moves no money. What does is checked against the chain every time: an approval by the
  operator, the choice of a strategy by the Worker.
  An unknown credential, a removed one and a wrong assertion get the same answer, and a credential named by two accounts
  signs in to neither. Two providers must give the same owners; a further one is asked only when the first two do not.
  When no two agree, or fewer than two answer, "try again" goes only to whoever proved to hold a passkey that may be an
  owner: one that a provider lists, or any that the account names when too few answered. Anyone else gets the refusal of
  an unknown credential. *Accepted:* the time of a refusal tells whoever knows a credential id that its account has such
  a record; a credential id is a random value that no answer of Mamoru gives to someone else. A home
  not deployed yet has its creation owners. The owners kept with the account carry the block they were read at, and an
  answer from an earlier block counts as no answer: a provider that is behind neither lets a removed passkey back in nor
  ends the sessions of an account that just added one. D1 itself refuses a credential id that another account, sign-up,
  second passkey or recovery already names.
  A signer that is gone ends the account's sessions and its open support links. When Mamoru made the removal and saw it
  land, at once, except on the device that approved it. Otherwise when the Worker next reads the owners (at a sign-in or right after it, the
  Security panel, or the daily renewal of a session), on every device. A session whose owners cannot be read at its
  renewal is not renewed: it goes on until its own end, 30 days after it was last issued. That of an account with no
  record is renewed all the same when too few providers answered, and not when they differ.

### The file on every Safe

- **RC-10** The Safes of an account are those in Mamoru's records: the home and each Safe Mamoru deployed, funded or
  set up. The file counts as a recovery method only when every one of them holds it: the module enabled, the same
  guardian, guardian threshold 1. Partial set-up reads "set up on 1 of 2 networks" and does not count. A Safe someone
  else deployed at the account's address is reported and changes nothing.
- **RC-11** Set-up runs on the home first and then on each other Safe. The number of prompts is said before the first
  one. It can be left and resumed; what is done is read from the chain. The home takes it only when each other Safe
  could take the same: it was read, a recovery can end there, and nothing there stops the set-up. What goes from the
  home to the others is what two independent providers show on it, each at a block of the last minute and not before
  the last change that is known, when it is prepared and again right before it is sent.
- **RC-12** A Safe with another guardian, or a second one, is shown as such and never counted or overwritten.
- **RC-13** A Safe created on another network after the file exists holds the guardian before any money reaches it.
  This is the V4 remote rule of #508, extended to siblings. Today's refusals go away only when the recovery on every
  Safe ships too: an account that can recover today never loses it by adding a network.
- **RC-14** Removing the file runs on every Safe and is reported as removed only when none holds it. A file that was
  on a Safe of the account and has no power there now, taken off or with its module turned off, is never set up again
  on any: it may have signed a request there that anybody who has it can send once the file is a guardian again
  (RC-28), and no read can show that it did not. A replacement has a new key and goes on every Safe. Each operator
  keeps the list of the files its Safes had, and only adds to it, on disk before anything that changes guardians is
  sent. A set-up is on it from its send, and counts once the Safe is past the nonce it was sent with. That a file is
  still there is taken from two independent providers, never from one. An account whose creation file left its home
  gets no new Safe on another network until a set-up can take that file off it: the same initializer would give it
  back its power there. Nor does Mamoru start on one that is there already while that file has power on it. That the
  home still holds the file is read from two independent providers then, since a file taken off outside Mamoru leaves
  no record. A withdrawal of the person's own money is the exception (otto/mamoru#664). A guardian that the
  home does not hold any more, the file or the team's Safe, comes off another Safe also when one signer is all that is
  left there: until it is off, whoever has it can recover that Safe. One that the home still holds stays while it is
  the last way back there. What the home holds is read for it, never taken from a record. While it cannot be read none
  that would stay there is a way back: the removal goes only where the signers are enough without it, and otherwise the
  answer is to try again. With two recovery modules on at the home it is the same, since what the second one holds is
  not read, but the answer is that it is the last way in: a minute does not end that. A Safe of the team that does not
  count is no way back anywhere, so it goes in every case.
- **RC-15** The set-up says which networks the file does not cover: those where the account has no Safe yet and whose
  first set-up would not hold the guardian.

### Starting a recovery

- **RC-20** The file is opened once to sign. Before that it is opened when it is chosen, only to tell whether the
  password is right: nothing is signed then, and the key leaves memory at once. In the opening that signs, it signs,
  first, a short proof of the account; then, once the list of Safes is back, the request text and one module request
  per Safe, all for the same new owner. The key leaves memory after that. The new passkey is made before the password
  opens the file (none is made in RC-37). It signs only for the Safes where it is a guardian at that moment: a
  signature for one that does not have it yet would become good the day it is set up there, and the list of RC-14
  would not refuse it. Before any request of the module is signed the browser asks the network of that Safe itself,
  by three nodes of different operators, that the module is on, that the file is a guardian there and which nonce
  comes next. Each node says the three of one block, and what two of them say alike counts. It signs no request when
  no two of them say the same within 20 seconds, or when they say other than the list: by the Worker's word alone the
  file could sign for a later nonce, good long after this recovery is over. Either side can be the one that is wrong or
  behind, so the page says that the two differ and not which one, and how to reach support. When the person was asked
  about a Safe that stays behind (RC-22), the nodes are asked again after the answer. While somebody can recover, the
  operator of the home asks the same nodes every half an hour, as the page would and about no account, and tells ops of
  one that is of no use, and of a network where fewer than two are well, so that no recovery starts there: nobody else
  would see it but the person who recovers. A node that sends the page, or the operator, to another address did not answer.
- **RC-21** The request text names every pair of network and Safe it covers. It also names each Safe left out. The
  browser builds the text and each request itself, from the passkey it just made, and never signs a hash it was given.
- **RC-22** The targets are the Safes of RC-10 except V4 remotes (RC-35), fixed when the attempt starts. The operator
  of the home builds the list from its own records and those it asks the other operators for, never from the Worker,
  and starts nothing while one does not answer. It refuses a signed text that lacks a Safe of that list, unless the
  text names it as left out and the chain shows it does not hold the file, or holds beside it a guardian that Mamoru
  did not add, or asks for two of them, or has two recovery modules on. That one is left out, whatever waits on it: a
  refusal would keep the home from being recovered for as long as it is so. With two modules on it is left out also when
  one of them was not read: for two modules when the file is on the other one, and else the list says that it could not
  be checked. So is one that its own operator knows with another home, for it would take no request of this one; no node
  can say that, so none is asked, and the person is asked about it with that reason. At home, and for one Safe recovered
  alone (RC-37), each of them refuses the start: with the file on one of two modules that are on, for good (409), whatever
  the other one says; and when that is not known for one that was not read, to try again (503). Whether the file recovers
  a Safe by itself is one rule, which the operator and the browser share. The browser
  asks the nodes of RC-20 whether the reason of each Safe that is left out is so. It signs nothing when two of them say
  that it is not: the file is a guardian there on a module that is on, and was said not to be; or it is not, or it
  recovers that Safe alone, and another guardian was said to keep it behind; or the passkey factory is there after
  all, or a Safe where none was said to be. When no two of them say the same of it, the start is not refused, or two
  nodes that are down on one network would keep the home from being recovered: the person is told that it could not be
  checked and that it stays behind if they go on. One that the list does not name at all is not asked about: on
  Ethereum it can be one that somebody else deployed (RC-10), with the file as guardian when the account was created
  with it, and a refusal would let anybody hold back the home's recovery. A Safe that was set up and stays behind stops
  the start until the person leaves it out by name, whatever it is said to hold: Mamoru reads the network's coin and
  what its registry names, and nothing tells it of anything else. One that was never set up stops it only when it holds
  some of those, or that could not be read, or the nodes could not say that it is not there. No Safe is added to the
  account while an attempt is open. The recovery of one Safe alone (RC-37) has its own check instead of this list.
- **RC-23** Nothing is sent until every target passes its check (the file is its guardian, the module is on, no request
  waits, the nonce is the signed one, the factory has code, the call simulates) and every operator has stored its
  signed requests. The home's operator then records one decision, send or drop, that is never changed. The others
  follow it, and ask for it when no message comes; the home's own request goes out only after every other operator
  confirmed it has the decision. One failure sends nothing anywhere and names the network. Each check runs again right
  before its own send. A request that did not reach its chain is sent again without the file, with the same checks and
  growing pauses. The operators keep it until the module's nonce moves (or RC-28), then delete it. It is never logged
  and no route returns it.
- **RC-24** The person sees one date: the latest of all the waits. Each network shows its own state beside it. One that
  an owner just cancelled or closed says so, and that the network is confirming it, for half an hour at most: until
  its block is final it is on record as one that waits, and nobody is to be asked for the same cancel twice.
- **RC-25** "Proved the file" means signed by the key that is the home's guardian on chain now. Before that, every
  request to the public routes gets one answer, whether the address exists, has a file, has a recovery or has other
  networks. A valid proof by any other key gets that same answer.

### Cancelling

- **RC-26** The cancel covers every Safe with a request waiting, whoever started it. Any approving signer of the Safe
  can make it. From the first audit on (RC-50) it depends on no flag. One that comes before its request is
  on chain cancels nothing: it says so, says to cancel again, and leaves nothing written as cancelled. The next one goes
  out with no wait of ours. On Ethereum neither what the relayer may spend in a day, nor its gas ceiling, nor another
  account's transaction in front holds back the first three of a Safe in a UTC day. They have a ledger of their own, and
  each may cost at most ten times that day's budget (0.05 ETH). One that is refused is an alert to ops. Later ones that
  day go as any other send, so that no account can spend for all the others by asking and cancelling: a request waits
  for days, and the next day is in time. Once that ledger has taken 0.05 ETH in a day, only the first of each Safe is on
  it. No limit of what others spent refuses a first one: ops is told when the ledger passes the day's budget, at each
  doubling, and when it reaches those 0.05 ETH.
- **RC-27** Until the home finalizes, an owner's act on any target ends the attempt: a cancel, a close (RC-28), or a
  change of the file that leaves its request impossible to send. One made through Mamoru ends it in the same step,
  before its block is final, also when nobody knows yet whether it ran. When the operator of another network does not
  answer whether it took one, nobody has checked who approved it: the attempt is held, not ended. Nothing of it is
  sent or finalized, the home included, until that operator says so, or its chain does in a final block from after the
  approval; a request that still waits there 15 minutes later was not stopped, and the attempt goes on. Each such
  approval starts the 15 minutes again, and the hold ends two hours after the first all the same. For two hours from
  when it was let go none holds it, and ops is told of one that nobody answered then: a session with no signer cannot
  stop a recovery by asking. The home is finalized only once that chain was read (RC-30), so nothing is lost by going
  on. Of an attempt that ended, Mamoru sends and finalizes nothing more on
  any network, except to close a request (RC-28), and offers the cancels that are left. Each Safe with a request
  waiting on chain keeps its lock until that request is cancelled or finalized; the others are free. A waiting request
  can still be finalized by anyone, and the screen says so. Mamoru does not take an ended attempt up again: a person
  with no signer who still wants the home's request to finish uses the static page (RC-51), and the states follow from
  the chain (RC-31). Once the home finalized, such a target is left behind (RC-37) and the others go on.
- **RC-28** A signed request that never landed stays valid until its nonce moves, even if the file is removed and set
  up again. While one exists the attempt stays visible, the lock covers that Safe only, and the app offers to close
  it: the relayer sends the kept request and the owner's cancel in one transaction, under the same rule as a cancel
  (RC-26). When somebody sent that request first, its call fails and the cancel takes out what waits, also one that
  another guardian of the account started, and the app says so; the cancel itself has to run, or nothing of it does.
  From the owner's signature on, Mamoru never sends that request by itself: if the close does not land, the owner
  closes it again. If the file is no longer a guardian of that Safe, the kept request is deleted and the lock
  released; the file stays on the account's list for good (RC-14), whatever becomes of the nonce. A request that is on
  no record any more (otto/mamoru#648) cannot be closed here: when it may still start, whoever asks to close one is
  told to make a new recovery file. Once its nonce is spent, and until two providers have that in a final block, the
  file that signed it is refused as one whose recovery ended a short while ago.

### Finishing

- **RC-30** Mamoru finalizes when the wait is over on every target: the home first, then the others. Before each
  finalize, the home's included, it reads the request and the nonce of every target not left behind, at a finalized
  block, with two providers that agree on Monad. A read that fails finalizes nothing in that pass; a cancel is RC-27. A
  failed send is retried without the person.
- **RC-31** *Home ready*: a finalized block shows, whoever sent the finalize, exactly one owner on the home, the new
  passkey's proxy, with a threshold of 1. *Bound*: every target shows the same, and no Safe was left out. *Split*: no
  request waits for Mamoru to send or finalize it, and some Safe was left out or behind; it turns to bound when the
  last of them is recovered. Until one of the last two the state is "2 of 3 networks done"; only bound is "recovered".
- **RC-32** From home ready, the new passkey signs in and approves on every Safe that shows it; owner changes stay
  locked. At bound or split, every operator releases the lock, except on a Safe with a request that never landed
  (RC-28).
- **RC-33** Home ready ends what the lost signers left: sessions, support links, rows of signers that are no longer
  owners, and every approval signed or prepared and not yet executed. The operator tells the Worker, so it does not
  wait for the new passkey's first sign-in. It is the only source of both states: the Worker stops binding on its own.
- **RC-34** The engine's permission is not tied to the owners and stays. The new owner sees it with its limits. Stop
  works from home ready on the home, and on each other Safe once it shows the new passkey.
- **RC-35** A V4 remote is not a target. Once the home changed, owner-move brings its money home with no approval,
  under its own lock, which can be taken while the recovery's is held. Bound does not wait for it. The file on it is
  the way out when Mamoru is down.
- **RC-36** The file stays as guardian. The app reads it back on every Safe and asks for a second signing method.
- **RC-37** A Safe left behind (cancelled, never landed, or set up later with the old owners) is shown as such and can
  be recovered alone, with the file and its own 7 days; one that does not hold the file can only be changed by its
  owners. No passkey is made: the new owners and threshold are those the home shows at a finalized block. The browser
  reads them from the chain itself, not from the Worker, and shows them. The operator accepts only that one Safe of the
  account, only if it does not show the home's set yet, and only for the home's set. It is done when that Safe shows
  it. The Worker compares the operator's owners and threshold with its own read of the home, before the file signs and
  again before the signed request leaves. The browser reads that Safe too, as in RC-20, before the file signs for it.
  Accepted: the browser cannot tell whose a Safe on Monad is. A Worker that lies could name the Safe of another account
  that has the same file, and the file would sign for it. This rests on one file being of one account: each file is
  made with its own random key (`secp256k1.utils.randomPrivateKey()` in `createRecoveryFile`,
  `apps/mamoru-app/src/web/lib/recovery-file.ts`), and a set-up always makes a new file. The whole address of the Safe
  is on the screen before the file is opened to sign.
  One file is of two accounts only when the owners of the second one add it there as a guardian by hand, outside
  Mamoru. Then a Worker that lies can have a recovery of the first one signed for the second one's Safe on Monad, with
  the owners that the first one gets. The owners of the second one bear that: no one else can have added the file, and
  whoever holds it could already recover that Safe without Mamoru. They can cancel until its wait ends.
- **RC-38** Owners that are not the ones asked for (`taken`): the nonce is read before the owners, so a cancel followed
  by an owner change is not mistaken for it. If an approving signer of the account is among them the lock is released;
  otherwise the account shows as held by others and an alert goes out.

### Networks without a Safe

- **RC-40** After a recovery no Safe is set up on a new network from the old owners, unless its first set-up holds the
  guardian. With the guardian, it is deployed and recovered with the file (RC-37) before any money reaches it.
- **RC-41** The app offers no deposit on a network where the new passkey cannot own the Safe. Money already at such an
  address is shown as out of reach, with the reason.

### Switching on

- **RC-50** Two gates, each an audit under #498 and the word of the owner of the product. *First gate*, for T1 and T2:
  before it, nothing of them reaches an account (`second_passkey_live`, off in the Worker and in the operators). After
  it that switch stays on (off again, a creation passkey that was removed would sign in, and the owner's other one would
  not): second passkeys sign in, sign-in follows RC-09 and any approving signer cancels. It goes on only with migrations
  0055 and 0056 applied, three independent providers for Base and two or more for every other network, and no credential
  id named twice in D1. It is not scopable: on, it reaches every account at once.
  From then on the Worker is not rolled back to a version without T2, for the same reason. The other approvals by a
  passkey that is not the creation one have their own flag, `approve_any_passkey`; an account whose home no longer has
  the creation passkey is in its scope whatever it says, or nobody could approve there. Off again, either of the two locks
  out an account that lives on its second passkey until it is back on; in an emergency that is still the right move,
  because a lock-out ends and a theft does not, so nothing refuses it. *Second gate*, for T3 to T7:
  `guardian_recovery`, refused while `approve_any_passkey` is off. A flag that is off means no new request, approval or
  finalize of its kind: the chain is still read, cancels work and spread, and kept requests are still deleted.
- **RC-51** With Mamoru down, a person with the file can start and finish the recovery on every network with a static
  page and any funded wallet. Afterwards the new passkey is linked back: it signs a challenge and the home shows it as
  its only owner, as in RC-31. A passkey that is one owner among several is no recovery.
- **RC-52** The screens that start a recovery need an agreed mockup before they are built.

## Decided here

- **The engine keeps working during the 7 days.** Its session key belongs to Mamoru, not to the lost passkey, and its
  policy cannot send money out. Stopping it would cost the person a week of yield and protect nothing.
- **A cancel on one network stops all, until the home finalizes.** Finishing where nobody cancelled splits the account
  between two owners. After the home, stopping would keep it split: the rest is finished or recovered alone (RC-37).
- **The home finalizes first.** Sign-in, owner-move and the other targets all read the home.
- **V4 remotes follow by owner-move only.** Two paths on one Safe race: a request left waiting there could reset the
  owners after the money moved.
- **Targets come from Mamoru's records, not from the chain alone.** Anyone can deploy a Safe at the account's address
  on another network; it must not be able to stop a recovery.
- **No email or ZK Email recovery here.** If it comes, it comes as another delayed guardian on this same path.

## Out of scope

Thresholds above 1, more than one guardian, a guardian that is a Safe, and the module of spec 017. When 017 ships, its
legs replace the per-Safe prompts of set-up, removal and cancel; no requirement here changes.

## Open questions

1. The mockup of the entry screens (RC-52). The proposed flow is in #497.
2. When the coordinator replays the signer factory on Monad (T0). It is permissionless, needs no key of ours beyond
   gas, and blocks every approval by a second or new passkey on Monad.
3. How the static page learns the address of a V4 remote with no Mamoru endpoint: written with the file when it is
   saved, or read from the home's history on chain.
