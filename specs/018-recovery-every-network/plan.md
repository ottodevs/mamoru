# 018: Plan

How, and what changes in today's code. Paths at origin/main `f5140738`.

## Order

A and B help every account and need no recovery. With C, a recovery of an account with one Safe on Base gives the
account back. D and E add the other networks. Screens come last because they need an agreed mockup.

A. approving signer (package and operator) → B. Worker and browser → C. home ready and bound → D. the file on every Safe →
E. the recovery on every Safe → F. screens and the static page. D is not offered to anyone before E ships (RC-13).

## A. The approving signer (RC-01 to RC-06)

Today `LiveAccount.webauthn` does two jobs: it derives the address and it is the key every check verifies.

- `packages/account/live`: `LiveAccount` keeps `webauthn` for the derivation. A new `ApprovingSigner` is one of `{
  kind: 'shared', key }` or `{ kind: 'proxy', key, address }`. It is always built from the key and the Safe's owners on
  chain: `shared` for the creation key when the shared signer is an owner, otherwise `passkeyOwner(x, y)`.
- One function makes the Safe signature for a browser assertion and one checks it, both taking an `ApprovingSigner`.
  They replace the direct uses of `browserOwnerSignature` and `verifyOwnerSignature`. The bytes for a proxy are those
  of `browserPasskeyOwnerSignature`, already tested on forks.
- `decodeOwnerSignature` accepts the signer it is told to expect, not only the shared one. The stored approval of an
  armed activation goes through it (`operator.ts:7004`).
- `packages/domain`: `OwnerSignature` gains `credentialId` (optional while old clients exist: absent means the creation
  passkey). The operator call gains the resolved key, never an address.
- Operator call sites: `operator.ts:6659-6670, 7004`, `backup-owner.ts:292-297`, `guardian.ts:246-251`,
  `bridge-out.ts:970-974, 1445-1449, 1735-1739`. Each reads the owners from the chain through one shared helper. A test
  fails when a route calls the old function directly.
- An armed approval keeps the key and kind of its signer, survives a restart with them, and the owners are read again
  before it is executed.
- After a recovery the shared signer is no longer an owner. A signature by the creation passkey then fails RC-03 with
  its own code, instead of a revert on chain.
- The proxy's code: `createSignerCall` joins the approval through Multicall3 when the proxy has none. Where the
  approval cannot be wrapped it runs first, after a simulation of the approval with the proxy's code as a state
  override. Multicall3 reports success for a call to an address with no code, so the factory is checked on its own at
  prepare, send and finalize. `signerFactoryDeployed(registry)` decides RC-05 at prepare.
- Gas: a proxy check costs more than the shared signer by one delegatecall. `estimateGas` with `approved` hashes
  (`operator.ts:4631`) must use the approving signer's address as `owner`.

## B. Worker and browser (RC-02, RC-07 to RC-09)

- `api/auth/routes.ts`: one lookup over the creation passkeys, `second_passkeys` and the recoveries, then one read of
  the home's owners whatever was found (a fixed address when nothing was), then `verifyOwner`. The answer is decided at
  the end. The 10-minute cache of the owner check is removed. Two providers; when neither answers, one retry answer for
  every credential.
- Second-passkey sign-in, the owner check and the cancel by any signer are behind `second_passkey_live` until the first
  gate, in the Worker and in the operators.
- A credential named twice in any of the three tables is refused; `credentialFree` and `ownCredentialState` look at
  `second_passkeys` too. Each credential has its own sign counter, verified mark and backup flags.
- `accounts` gains `session_epoch`, a number the cookie carries. A cookie with a lower one is refused before it is
  renewed. A signer removal and home ready raise it. It replaces any comparison of times, which cannot order two events
  of the same second.
- `signOwnerTx(tx, credentialIds)`: a list. Each prepare answers with the credentials that can approve on its Safe;
  `GET .../guardian` gives the same per network for the panel (it reads the chain, so not on the session, asked on every load).
- The panel copy "Mamoru cannot approve with it yet" and the exclusion from the count go away per account when RC-08
  holds.
- Two findings of #592 are fixed first because this builds on them: the pending second passkey is kept only after its
  proof and never overwrites another, and `PUT /:accountKey/passkey-backup` binds the credential the panel showed.

## C. Home ready and bound (RC-31 to RC-38)

- `RecoveryRecord.state` gains `ended` (RC-27, with the lock kept per Safe while its request waits), `home_ready`,
  `bound` and `split`. `tickGuardianRecoveries` keeps reading a `done` or `taken` record instead of skipping it, moves
  it when final blocks say so, and releases the owner-set lock at `bound` or `split` once the Worker answered that it knows:
  before that the new passkey does not sign in and could not cancel the next recovery (`openRecoveries`).
- "A finalized block shows" (RC-31) without reading old state. Finality on Base comes about 20 minutes and thousands of blocks
  after a block, and a node need not keep the state that far back. So a pass reads the head's state, by the block's hash
  (`requireCanonical`), and when that shows the recovery done, cancelled or its owners changed, the record keeps the block's
  number and hash (`RecoveryRecord.seen`). Later passes read two headers and no state: the finalized number first, then the
  block of the kept number. Another hash is a reorg: forgotten, and read again from the start. The same hash at or under the
  finalized number is final. Until then the record leaves its state for nothing else, whatever the new passkey does.
- While T3 recovers accounts with one Safe only, the Base operator also reads the account's address on Ethereum. An account
  that once moved money from there has a Safe with the first passkey as its owner, and no record says so. With code there a
  recovery is not offered, and one that ran is `home_ready`, not `bound`, unless that Safe has the new passkey as its one owner;
  not readable is the same. It is stricter than RCS-37, which T5 brings: anyone who deploys that Safe can hold back a
  recovery until then. It needs `MAMORU_L1_RPC_URL`.
- The operator is the only one that decides. It tells the Worker of both states, again until it is acknowledged. The
  Worker stops writing `bound_at` from a read of its own at `latest`; the column keeps the operator's `home_ready`. The
  message names the Worker's challenge the recovery came with, since two can name the same key. Only a live operator tells
  it: a shadow, a lab or a fork may run on a copy of the state.
- `recoveredAccount` stops putting the new key in the `passkey_*` fields of the account row: the creation key and the
  approving key are two fields.
- In `advance()` the nonce and the owners are read at one block (RC-38). `taken` needs the nonce moved: with it unspent the
  request may still land, so the record goes on by its own rules and the person is told that others hold the account.
- `AccountContext.owners` stays the creation set (it derives the address). Paths that mean "the owners now" already
  read the chain (`homeOwnersOnChain`); the phase lists every use of `ctx.owners` and `ctx.passkey` and marks each one
  as derivation or as current owner. Two that matter: `boundOwners` for V4 and the owner-move target.
- Owner-move for V4 starts from the same signal as an added signer: the home's owners differ from the bound ones. It
  has its own lock, which can be taken while the recovery's is held, and `bound` does not wait for it.
- A network with no Safe yet (RC-40). The address commits to the creation owners, so a Safe there would start with the lost
  passkey whatever the home did, and its owners alone do not say who approves:
  - Ethereum, `BridgeOut.assertHome`: while the Safe has no code, whoever approves must approve on the home too, with the
    home's owners now. The lost passkey is refused for that and the new one because its proxy is no owner there, so what is
    at that address waits (RC-41). Asked of the chain, whatever the switches and the operator's record say: a record is
    dropped at some point, and an owner changed outside Mamoru never had one. A Safe that is there is asked for its own
    owners and the home is not read. The set-up of a sibling was refused already once the home lost an owner (`siblingAdds`).
  - Monad, a design-C Safe: `remoteFor` commits to none, and `provisionRemote` asks for none that was approved before, once
    the home no longer has an owner it was created with. A V4 remote is derived from the home's owners now and needs nothing.
    Left: a design-C Safe approved before and not created yet has its own row, and the Monad operator does not know its home,
    so there the creation passkey still approves. Mamoru sends nothing to such a Safe and recovers no account that has one;
    what is left is money sent to it directly, after an owner change made outside Mamoru.
  - `firstPasskeyGate`: the operator refuses to remove the creation passkey whoever approves and whatever Safes there are,
    as the Worker does (RC-06), so no removal through Mamoru leaves an account in this state. T4 and T5 lift it.
- Dropped at home ready: `armed`, prepared transactions, the kept nonce-0 signature of a V4 remote (its money is moved
  first when the remote is not deployed). `session_epoch` goes up, open support links are spent, `second_passkeys` and
  `account_owner_sets` are rewritten from the chain's set.

## D. The file on every Safe (RC-10 to RC-15)

- `planGuardian(targets, reads, guardian)` already gives one step per Safe. The Security panel uses it for the home
  only.
- Ethereum: the Base operator relays it, with the port the second signer uses (`siblingBackup`). Monad: the Monad
  operator, through `RemotePeer`. For a V4 remote `remoteGuardian` prepare and submit exist and have no client.
- `guardianGate` stops refusing when each other Safe has a relay that can take the guardian and every operator reports
  the capability of E, never on the flag alone (RC-13). It also looks at a remote named at creation, as `recoveryGate`
  does. It reads the guardian of each Safe on chain instead of `ctx.guardian`, which today refuses a second set-up
  after a removal. State `guardian` stays about the home. `filesHad` lists the files each Safe has had (RC-14): it is
  written when a read shows one there, before a set-up or a removal is sent, and at boot from the records of before. A
  set-up is listed with the Safe's nonce it was sent with, and counts once the Safe is past it, whoever reads it and
  whatever became of the answer: one that never left can be sent again, and one whose nonce went to something else asks
  for a new file. A removal that failed changes nothing, because the file is still there. An account the operator never
  stored is stored with it right before the send; if the disk takes neither, nothing is sent.
- A guardian on the list of a module that is off has no power there (`inPower`), and what asks whether a file is on a
  Safe goes by that. The reach and the file are asked again when the send's turn comes, under the owner-set lock, for ten
  seconds at most: every other send of the relayer waits meanwhile. Past that nothing is sent (503), what had not been
  asked is not, and what answers later writes nothing.
- `BridgeOut` asks what leaves the account's Safe on Ethereum with the guardians of its home (`siblingGuardians`) before
  its set-up starts there: at the prepare, before the relayer pays for anything, as the last thing before that Safe is
  made or enabled, under the owner-set lock, again once it is made, and before an enable is sent again. The home is read
  by two providers. The files it adds, and the one it takes off, are on the list before the enable is sent, as those of
  any other set-up, and the row of that set-up says "done" only after what it did is on the list.
- Each of the two Safes is one of three things there: what it holds, not made, or not read (`SafeKnown`), and
  `guardianFollow` cannot be asked without saying which. Not made starts with the account's own set-up. Not read is a
  503: a Safe known to be there that a node does not find, a home that shows less than the record, or one whose file of
  the creation is in doubt.
- A Safe that is there was made with the file of the creation. Without it now, it was taken off there, and no set-up
  puts it back, whatever the home has: `guardianFollow` refuses it, for the operator and for the Worker (RC-14).
- Until every Safe is recovered that set-up adds none (`siblingMayStart`). If the file of the creation left the home, the
  Safe is not made, and one that is there already is not enabled, nor its enable sent again, while two providers of
  Ethereum say that the file has power there. One that Mamoru runs already is not asked.
- With two recovery modules on at home the file may be on the one that is not read. That is kept as a doubt apart from
  the mark (`creationFileUnsure`), by two providers too, and it stops the Safe on Monad as the mark does. The mark
  takes its place once the file is known to have left. That it is there is said by two providers at a later nonce of the
  home than the one of the doubt, because a read that began before can answer after.
- A move of money and a conversion do not ask: the owner's money leaves only through that Safe (otto/mamoru#664).
- The relayer pays for two changes of guardians a day per account on Ethereum, and only for a Safe Mamoru knows of.
- Monad: the operator of the home sends the request to the one there with what the home holds by two providers. That one
  reads the home itself, by its own node, and does nothing when it does not see the same. Its answer is about that Safe or
  it is none. `GUARDIAN_UNKNOWN` when an approval went out and nothing came back.
- Every Safe on Monad comes from one request, `RemotePeer.provision`, and each request there asks first (`remoteMayStart`).
  Before the passkey signs the guardians of that Safe, and before it is made, the home is read by two providers: a file
  taken off outside Mamoru leaves no mark. The read settles a doubt too. While it does not, nothing is signed for any other
  Safe, one that is there included, and none is made by a home that shows less than its record: 503. When the last answer
  of that operator was that the Safe runs or waits for its owner's signature, nothing can be made by asking, and nothing
  is read; nor for one that is known here to be there, which cannot be made again. That answer does not count when a
  signature crossed it, and for a request that does not say what the home holds, an empty list too, that operator makes no
  Safe that follows its home and uses no kept signature, whatever its own node shows. A node there that finds no Safe where
  there is one does no harm: what is signed is of nonce 0, which that Safe takes only while no guardian was ever put on it
  or taken off.
- What came on a Safe of the account or left it is written down with the nonce that did it (`guardianMoves`): a removal as
  the last thing before it is sent, a set-up once it is seen there, one that this operator's own node misses, and what two
  providers agreed on. A read of that Safe by two providers that is not past the nonce may be from before it, so for two
  minutes it says nothing, on any network. One function asks it, the one that every such read goes through
  (`guardiansConfirmed`). Two minutes are enough: a provider counts only with a block of the last 60 s, so what two of
  them agree on after that is later. A removal that can still run is the one that holds for longer, while the Safe is at
  its nonce. The same removal can be approved and sent again meanwhile.
- One node alone makes that read wait, and nothing more: this operator's node can be the first to show that a guardian
  left, and it can be wrong. What lasts is of two providers, asked at the look at the account that shows something else
  than its record. A guardian that only this node shows, and that no record names, keeps a Safe elsewhere from being made
  until two providers say whether it is there (otto/mamoru#512): making one can wait, so silence does not open it. What
  an owner needs to stop a recovery, or to take a guardian off, asks none of these.
- A Safe there takes the guardians its home holds, whichever they are: the bare one is made without the file of the
  creation when that one left. A signature kept for others is dropped, and never sent. One that is there and is not to take
  that file keeps what it has.
- Money goes to a Safe on Monad that was made after the home had a guardian only while it holds the same ones, read by
  both operators. One at work from before keeps its money moving until its owner signs there: that it waits is on disk
  before the guardians are sent there, since the answer can be lost, and goes only when that operator refused them.
- Accounts with a remote named at creation and the file on the home only are found with a query and shown as "1 of 2".
- A sibling set up after the file: the guardian calls go in the same Safe transaction as the sibling's own set-up, so
  no money reaches it before (RC-13). Its deployment without that transaction leaves it unfunded.

### What the operator of the home writes down of it

A note is written before the step it is about, or is of what a read showed. What lasts is of two independent providers, or
of a transaction that this operator sends. There is one list of what moved, `guardianMoves`, and one rule for it, in one
function (`pastEveryMove`): a read of two providers that is not past the nonce of a move says nothing for two minutes, and
nothing at the very nonce of a removal for as long as that one can run. "Two minutes" is twice the age that a provider's
last block may have, from the time that is kept with the move to the one when the read began; a time that is still to come
counts as of now, once. A block more than 30 s ahead of this operator's clock is refused as an old one is: a clock that is
behind would take old blocks for new ones.

What a status of the home shows is written down right after it is read, and under the lock of the owners where it is the
end of a set-up or a removal: never after a wait, in which something later can land.

| Note | What it says | Written | Goes | Can one wrong answer hold the account, or mislead it, for good? |
| --- | --- | --- | --- | --- |
| `guardianMoves` {chain, safe, address, nonce, at, by, settled} | This guardian came on that Safe or left it with that nonce. | `removal`: the last thing before the broadcast, with the nonce it spends. `setup`: when it is there, or its receipt is, with the nonce we sent it with; the team's Safe beside a file on record, before the broadcast. `look`: this operator's own node misses one that was there at its last look. `found`: this node shows one on the home that no record names. `two`: two providers put one on the record of the home, or took one off. | After its time it says nothing, and the last one of each kind takes the place of the one before. Each nonce of a removal has its own, until two providers show that Safe past it: from then on it is a `two` as any other. One that was stopped before the broadcast leaves none. A `look` goes when this node shows that guardian again after the two minutes. A `found` ends when two providers past every move say, with one recovery module on, whether that guardian is there: if it is, it is on the record and off this list; if it is not, it is `settled` until this node does not show it any more. There are eight at most, and a settled one makes room. | No. Two minutes. A node that goes on saying the same starts no second wait. One that says each time something else, there and not there, starts one each time: at the end of each the read passes. A removal that was signed with a nonce the home never had holds for two minutes too. A `found` that is not settled keeps Safes elsewhere from being made for as long as the two are silent, and nothing else: the pass that wants to make one asks them, and their answer ends it, whatever this node goes on saying. |
| `creationFileLeft` | The file of the creation left the home. | By two providers past every move, one recovery module on or none. | Never. | No: one node, and the receipt of its removal, do not write it. |
| `creationFileUnsure` {nonce} | Two recovery modules were on at that nonce, and the file is not on the one that is read. | By two providers. | By two providers past that nonce that show it there. By two that do not: `creationFileLeft` takes its place. | No: the nonce is of two providers. |
| `filesHad` {chain, address, sent, gone} | The files each Safe has had, or was sent with that nonce. | Before each send, on disk, or nothing is sent. By each read, of one node too. | Never. `gone` is of a read, and a later one that shows the file ends it. | One file, not the account. A file that is refused for it has no power there by two providers. If a node made it up, that file cannot be set up, and a new one can. |
| `guardian` {at, pending, proof} | The guardian of the home that Mamoru set up, or that two providers found. | Before the set-up is sent, with its nonce (`pending`). One that nobody recorded, by two providers. | By two providers past every move that do not show it: a pass asks them too while a removal of it is not settled. `pending`, by a look that shows it. | No. One node puts nothing on it and takes nothing off it. That is with `RECOVERS_EVERY_SAFE`; until then one node does both, see below. |
| `teamGuardians` | The Safes of the team that the home holds, for a start that has them in no setting any more. | By a look that shows one of the settings. | By a look that does not. | No: the next look puts it back. What waits for the home's guardians goes by the record too. |
| `oneAuth.remote.guardian` {held, at} | Money for the Safe on Monad waits until it holds what the home holds. | Before the request that puts guardians there, on disk, or nothing is sent. With the first line that names that Safe or calls it ready. | `held` is of each answer of the operator there. The mark, only when that request was refused before anything left, and not for a guardian that is there: one request at a time, under the owner-set lock, and the pass that asks waits for it. | No. `held` is asked again at each pass. |
| `remoteGuardianSigs` (operator on Monad) | What the owner signed for a Safe that is not made. | Before the owner is told that it is kept. | When that Safe is there, or when the home, by two providers, holds something else. | No. The owner signs again. |

**What it stops.** What would be made or set up by an old read of it: a set-up on another network, one on the home of a
file that was on it before or beside a file of the creation, the start of the Safe on Ethereum, and the making, the
signature and the key of one on Monad, so also a change of owners that makes a new one there. It stops no removal of a
guardian, and no cancel of a recovery.

**What it costs.** Nothing by itself: no pass asks for it, and the pass that finalizes a recovery waits for none of it. One
read of two providers is 14 calls to each. It is made at a look at the account, and only while this operator's node shows
something else than the record. An account like its record costs none in a day; one that is not, one read for each look
until two providers settled it, and with two recovery modules on that is for as long as they are. A pass that wants to
make a Safe on Monad asks again after 1 minute, 2, 4 and so on up to 60, whether the home stops it (no answer, a removal
that can still run, a guardian on record, two modules) or lets it and the operator there does not make it: at most 30 reads
in a day, 840 calls, for one account with such a Safe to make. The same goes for an enable on Ethereum that is held back. So
what a pass makes can come up to an hour after what stopped it is over. What an owner does is asked at once, each time, and
ends that wait: a signature for that Safe, a move to V4, a start.

**While `RECOVERS_EVERY_SAFE` is false.** The record of the guardian (`guardian`) is what it was: it follows this operator's
own node at each look and at the receipt of a removal (`recordGuardian`, `submitGuardianRemove`), and no `found` is
written. Two providers change nothing of it. So one node that is wrong can take a guardian off the record, and a Safe on
another network is then made without it. Two ways are as before this spec: a set-up whose nonce that node shows as spent,
with no guardian there, and what it shows after a removal. One is newer: an account created with a file has the team's Safe
on record, and that node can take it off too. The file of the creation is not of one node: where two providers do not show
it on the home, or cannot say it, no Safe is made with it, and that is all that this list adds until then. For this reason
`guardian_recovery` is opened to nobody but accounts named by their key until the constant is true. The constant chooses one
rule or the other, for every account, and the old one goes in the commit that turns it.

**What it does not cover.** A guardian that somebody puts on the home outside Mamoru is not known here before somebody looks
at the account. A `look` that was wrong and that no later look corrected is the same one when that guardian does leave,
outside Mamoru: it starts no wait of its own. A `found` that two providers denied is the same one for as long as this node
goes on showing it: if that guardian is put there later, outside Mamoru, and the two are silent then, it keeps nothing back
until they answer.

The operator of the pull request before this one (#697) keeps the block of the last receipt in place of this list, with no
end: a receipt with a block far ahead holds the reads of that Safe for good. No operator is deployed from a commit between
the merge of #697 and that of #699.

The answers `RemotePeer` keeps (runs, waits for its owner) are in memory. They only spare a read for a request that cannot
make a Safe, and one that a signature crossed does not count.

## E. The recovery on every Safe (RC-20 to RC-28, RC-30, RC-37)

What exists is for one Safe and has to change first: `GuardianRecoveryRelay.prepare` drops every other prepared entry of
the account, `RecoveryAccount` has one `safe`, the proof is checked against one chain id, `AccountState` holds one
`guardianRecovery` and the tick skips records of another chain. Prepared entries and records are keyed by account, chain
and Safe, tied by an attempt id. The Base operator has a relay for Base and one for Ethereum. The old field is still
written, so an older version keeps the lock after a rollback.

1. **New passkey.** Created and proved in the browser before the file is opened.
2. **Proof.** The file signs `(domain, account, guardian, server nonce, time)`. The Worker reads the home's guardian on
   chain and compares it with the signer. Only then does it answer with the targets, their nonces and the Safes left
   out.
3. **Targets.** Each operator lists its Safes from its own state: home, Ethereum sibling, design-C Safe. The home's
   operator asks the others through `RemotePeer` and joins them, at prepare and again at submit. It compares the signed
   text with that list (RC-22); each operator does the same with its own part. The answers carry the guardian each Safe
   shows on chain, so a Safe that holds the file cannot pass as left out.
4. **Sign.** `recoveryRequestMessage` has one line per target and one per Safe left out. The browser builds it and the
   EIP-712 data of each request from the owner it derived itself, and signs with `signTypedData`. A file held in a
   wallet asks once per signature.
5. **Preflight, stage, send.** Every target runs `checked` and an `eth_call`. The home's operator records the attempt
   as `staging`; then every operator stores its signed requests as `staged`, with its lock. The home's operator writes
   its decision to its own state (send when all are stored, drop otherwise) and then tells the others, again until each
   confirms. It sends its own request after the last confirmation. A `staged` record is never retried; with no message
   for a minute it asks the home's operator, drops on "drop" or on "no such attempt", and stays staged on "staging" or
   while nobody answers. Each send runs after its own check.
6. **Retry.** A record in `sending` whose transaction is pending nowhere is checked, simulated and sent again, with
   growing pauses. An operator that is not the home's asks the home's before each send, and sends only on "send". A
   transaction that is mined and reverts is told, and after three of them nothing is sent until a person looks. A refusal
   that cannot change (another guardian, nonce spent) stops it: RC-27.
7. **Cancel.** `prepareCancelRecovery` takes a target. The banner lists the Safes with a request waiting
   and runs the cancels one after another. `recovery-watch.ts` reads today the home and the Safes on Monad: the one on
   Ethereum is not read, and the banner lacks the Monad one that follows the home, until otto/mamoru#652. For a request that never
   landed, Multicall3 sends the kept request and the owner's `cancelRecovery` together (RC-28).
8. **Finalize.** Before each one, the reads of RC-30, made by the operator that finalizes: a message from another
   operator makes it faster, never decides. Home, then the rest; the rest only after the home shows the new proxy.
9. **One Safe alone.** Steps 2 to 8 with one target. Step 1 is skipped, and the check of RC-37 takes the place of the
   list in step 3: the new owners are the home's, read by the browser from a public RPC and by the operator at a
   finalized block (RC-37). There is no home attempt to wait for.

With the flag off, steps 1 to 6 and 8 refuse; the tick, the cancels and the deletion of kept requests go on. During the
deploy window the Base operator accepts the old text for one target.

## F. Screens and the static page

- Entry on the sign-in card, account, choice of the file, new passkey, password, waiting screen (the flow proposed in
  #497 with the passkey before the password). The new passkey is made from a direct tap; everything it needs is fetched
  before (Safari's user-gesture rule).
- The progress of one attempt is one screen: the date, then one line per network.
- `scripts/walkaway/recover.html`: static, no Mamoru endpoint. It reads the Safes over a public RPC, opens the file in
  the page, signs, sends from the person's wallet and finalizes later. It shares its code with
  `packages/account/guardian`. It includes V4 remotes. It checks the factory before each send, and has no third-party
  script, a strict content policy and a published hash.
- Linking a passkey back after it (RC-51): a signed challenge, `passkeyOwner(x, y)` as the home's only owner with
  threshold 1 at a finalized block, then the operator's record and the Worker's row as in C.

## Data

- A needs none. B adds `session_epoch` and the per-credential columns of `second_passkeys`. D adds the per-Safe state
  of the file. E adds the attempt id and targets to `guardian_recovery_challenges`. One D1 migration per phase that
  needs it, additive.
- Operator state: records per target beside the old field, which the previous version reads (it keeps the lock).

## Deploy order

Monad operator, then Base operator, then Worker, as for #508. An older Worker sends no `credentialId` and keeps working.
An older operator refuses a targeted request, so the Worker offers it only when both report the capability.
