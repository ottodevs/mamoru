# 018: Recovery on every network, with a passkey that can approve

Ticket: otto/mamoru#613 (milestone "Account recovery · two methods per account"). Related: #497 (sign-in and signing
with the recovery file), #512 (recovery file as a guardian with a 7-day delay), #496 (second passkey), #494 and #508
(owner set on every chain, owner-move of V4 remotes), #498 (audit gate), #592 (open findings of the Security panel),
spec 017 (one approval per owner operation; this is its finding 2).
Status: draft r1, 23 Dec 2026.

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
3. **The account stays locked after the recovery.** `tickGuardianRecoveries` marks the record `done` and keeps the
   owner-set lock "until it is bound to it". No code binds it.
4. **Only accounts with one Safe, on Base, are offered it.** `recoveryGate` refuses any account with a remote, a sibling
   or a policy bucket on another network. `guardianGate` refuses the set-up of the file on them, and once an account
   has the file, no Safe is set up on another network. The cancel is Base only.
5. **Monad has no signer factory.** `SafeWebAuthnSignerFactory` has no code there, so a recovered passkey could own a
   Safe on Monad and not sign for it.
6. **There is no screen to start it** (#497, review finding 1).

Every Safe has its own guardian list, nonce, request, wait and finalize. What is shared is the file (one key, the same
guardian address) and the new owner (the proxy has the same address on every chain).

## Decision

**One sentence:** the person opens the file once, and Mamoru recovers every Safe of the account to the same new passkey,
which can then do everything the first passkey did.

- **No new contract.** The deployed recovery module and the signer factory are enough.
- **One opening of the file signs for every network.** The file is a local key: it signs one request per Safe in the
  same step, with no extra prompt. Spec 017's module is not needed for this.
- **The account is recovered when every Safe is.** One result and one date for the person, per-network detail beside it.
- **Creation keys and approving signers are two things.** The passkey an account was created with derives its address
  for ever. Who can approve is read from the chain.
- **The first two tasks help everyone, not only recoveries:** a second passkey starts to sign in and approve.

### Prompts

| Operation | Today | This spec | With spec 017 |
|---|---|---|---|
| Set up the file | 1, one-Safe accounts only | 1 per Safe | 1 |
| Start a recovery | 1 opening of the file, one-Safe accounts only | 1 opening of the file, plus the new passkey | same |
| Cancel a recovery | 1, Base only | 1 per Safe with a request waiting | 1 |
| Finish a recovery | 0 | 0 | 0 |

## Requirements

### A passkey that can approve

- **RC-01** The account context names the creation passkey and the approving signer separately. The creation passkey
  derives the address and never changes; nothing replaces it after a recovery.
- **RC-02** An approval names the credential that made it. The Worker resolves it to a key of that account: the creation
  passkey, a second passkey, or the bound recovery. Any other credential is refused before the operator is called.
- **RC-03** The operator derives the owner address from the key itself (the shared signer for the creation passkey, the
  proxy for any other) and reads the Safe's owners from the chain. It refuses a key whose owner is not in the set. It
  never takes the owner address or its kind from the Worker.
- **RC-04** Before the relayer spends gas, the signature is checked off chain against that key and that hash, and the
  whole call is simulated.
- **RC-05** On a chain where the proxy has no code, the relayer creates it before or with the approval. Where the factory
  has no code, the operation is refused with its reason before any prompt.
- **RC-06** Every owner operation accepts every approving signer: withdraw, start, stop, add and remove a signer, set up
  and remove the file, cancel a recovery, bring money home, convert. There is no path left that accepts only the
  creation passkey.
- **RC-07** The passkey prompt asks only for credentials that can approve on that Safe now.
- **RC-08** A second passkey signs in and counts as a signing method once RC-02 to RC-06 hold on every Safe of the
  account, and not before.

### The file on every Safe

- **RC-10** The file counts as a recovery method only when every deployed Safe of the account holds it: the module
  enabled, the same guardian, guardian threshold 1. Partial set-up reads "set up on 1 of 2 networks" and does not count.
- **RC-11** Set-up runs on the home first and then on each other Safe. The number of prompts is said before the first
  one. It can be left and resumed; what is done is read from the chain.
- **RC-12** A Safe with another guardian, or a second one, is shown as such and never counted or overwritten.
- **RC-13** A Safe created on another network after the file exists holds the guardian before any money reaches it. This
  is the V4 remote rule of #508, extended to siblings. Only then do today's refusals go away.
- **RC-14** Removing the file runs on every Safe and is reported as removed only when none holds it.
- **RC-15** The set-up says which networks the file does not cover: those where the account has no Safe yet and whose
  first set-up would not hold the guardian.

### Starting a recovery

- **RC-20** The file is opened once. It signs the request text and one module request per Safe, all for the same new
  owner. The key leaves memory after that.
- **RC-21** The request text names every pair of network and Safe it covers. A V4 remote has another address than the
  home, so one address and a list of chain ids is not enough.
- **RC-22** Nothing is sent until every Safe passes its check: read at the same time, the file is its guardian, the
  module is on, no request waits, the nonce is the signed one, the factory has code, and the call simulates. One failure
  sends nothing anywhere and names the network.
- **RC-23** A request that did not reach its chain is sent again without the file. The operators keep the signed request
  until the module's nonce moves or the attempt ends, then delete it. It is never logged and no route returns it.
- **RC-24** The person sees one date: the latest of all the waits. Each network shows its own state beside it.
- **RC-25** The answers of the public routes do not reveal whether an address has a file, a recovery or a Safe on
  another network to someone who did not prove the file.

### Cancelling

- **RC-26** The cancel covers every Safe with a request waiting, whoever started it. It works with every flag off.
- **RC-27** A cancel seen on any Safe ends the attempt. Mamoru sends and finalizes nothing more for it on any network,
  and offers the cancels that are left. A waiting request that is not cancelled can still be finalized by anyone, and
  the screen says so.

### Finishing

- **RC-30** Mamoru finalizes when the wait is over on every Safe: the home first, then the others. A failed send is
  retried without the person.
- **RC-31** The recovery is finished when every deployed Safe shows exactly one owner, the new passkey's proxy, with
  threshold 1. This is read at one finalized block per chain. Until then the state is "2 of 3 networks done", never
  "recovered".
- **RC-32** Then the account is bound: the new passkey becomes the approving signer everywhere and the owner-set lock is
  released. If the home is done and another Safe is not, the new passkey can already withdraw from the home; owner
  changes stay locked.
- **RC-33** Binding ends what the lost signers left: app sessions opened before it, support links, rows of signers that
  are no longer owners, and every approval signed or prepared and not yet executed.
- **RC-34** The engine's permission is not tied to the owners and stays. The new owner sees it with its limits, and Stop
  works from the first minute.
- **RC-35** A V4 remote follows through owner-move once the home changed. Its own request is the way out when Mamoru is
  down.
- **RC-36** The file stays as guardian. The app reads it back on every Safe and asks for a second signing method.

### Networks without a Safe

- **RC-40** After a recovery no Safe is set up on a new network from the old owners, unless its first set-up holds the
  guardian. With the guardian, it is deployed and recovered with the file, with its own 7 days, before any money
  reaches it.
- **RC-41** The app offers no deposit on a network where the new passkey cannot own the Safe. Money already at such an
  address is shown as out of reach, with the reason.

### Switching on

- **RC-50** Everything runs behind `guardian_recovery`, off in production until the audit gate of #498 passes and the
  owner of the product says so. Tasks T1 and T2 have their own flag.
- **RC-51** With Mamoru down, a person with the file can start and finish the recovery on every network with a static
  page and any funded wallet.
- **RC-52** The screens that start a recovery need an agreed mockup before they are built.

## Decided here

- **The engine keeps working during the 7 days.** Its session key belongs to Mamoru, not to the lost passkey, and its
  policy cannot send money out. Stopping it would cost the person a week of yield and protect nothing.
- **A cancel on one network stops all.** The other reading (finish where nobody cancelled) splits the account between two
  owners.
- **The home finalizes first.** Sign-in, owner-move and the other followers all read the home.
- **No email or ZK Email recovery here.** If it comes, it comes as another delayed guardian on this same path.

## Out of scope

Thresholds above 1, more than one guardian, a guardian that is a Safe, and the module of spec 017. When 017 ships, its
legs replace the per-Safe prompts of set-up, removal and cancel; no requirement here changes.

## Open questions

1. The mockup of the entry screens (RC-52). The proposed flow is in #497.
2. Whether the replay of the signer factory on Monad waits for the first account that needs it or is done now (T0). It is
   permissionless, needs no key of ours beyond gas, and blocks everything on Monad.
