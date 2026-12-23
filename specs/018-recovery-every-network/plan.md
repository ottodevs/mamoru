# 018: Plan

How, and what changes in today's code. Paths at origin/main `f5140738`.

## Order

A and B help every account and need no recovery. With C, a recovery of an account with one Safe on Base gives the
account back. D and E add the other networks. Screens come last because they need an agreed mockup.

A. approving signer (package and operator) → B. Worker and browser → C. bind after a recovery → D. the file on every
Safe → E. the recovery on every Safe → F. screens and the static page.

## A. The approving signer (RC-01 to RC-06)

Today `LiveAccount.webauthn` does two jobs: it derives the address and it is the key every check verifies.

- `packages/account/live`: `LiveAccount` keeps `webauthn` for the derivation. A new `ApprovingSigner` is one of
  `{ kind: 'shared', key }` or `{ kind: 'proxy', key, address }`. It is always built from the key: `shared` only when the
  key is the creation key, otherwise `passkeyOwner(x, y)`.
- One function makes the Safe signature for a browser assertion and one checks it, both taking an `ApprovingSigner`.
  They replace the direct uses of `browserOwnerSignature` and `verifyOwnerSignature`. The bytes for a proxy are those of
  `browserPasskeyOwnerSignature`, already tested on forks.
- `decodeOwnerSignature` accepts the signer it is told to expect, not only the shared one. The stored approval of an
  armed activation goes through it (`operator.ts:7004`).
- `packages/domain`: `OwnerSignature` gains `credentialId` (optional while old clients exist: absent means the creation
  passkey). The operator call gains the resolved key, never an address.
- Operator call sites: `operator.ts:6659-6670, 7004`, `backup-owner.ts:292-297`, `guardian.ts:246-251`,
  `bridge-out.ts:970-974, 1445-1449, 1735-1739`. Each reads the owners from the chain through one shared helper. A test
  fails when a route calls the old function directly.
- After a recovery the shared signer is no longer an owner. A signature by the creation passkey then fails RC-03 with
  its own code, instead of a revert on chain.
- The proxy's code: `createSignerCall` joins the approval through Multicall3 when the proxy has none, or runs first
  where the approval cannot be wrapped. `signerFactoryDeployed(registry)` decides RC-05 at prepare.
- Gas: a proxy check costs more than the shared signer by one delegatecall. `estimateGas` with `approved` hashes
  (`operator.ts:4631`) must use the approving signer's address as `owner`.

## B. Worker and browser (RC-02, RC-07, RC-08)

- `api/auth/routes.ts`: sign-in looks up, in constant work, the creation passkey, then `second_passkeys`, then a bound
  recovery. A second passkey signs in only when the home Safe shows its proxy as owner, with the same re-read rule as
  `recoveredAccount`. A credential named by two accounts stays refused.
- `signOwnerTx(tx, credentialIds)`: a list. `/api/me` gives the credentials that can approve, from the recorded set and
  the last owners read.
- The panel copy "Mamoru cannot approve with it yet" and the exclusion from the count go away per account when RC-08
  holds.
- Two findings of #592 are fixed first because this builds on them: the pending second passkey is kept only after its
  proof and never overwrites another, and `PUT /:accountKey/passkey-backup` binds the credential the panel showed.

## C. Bind after a recovery (RC-31 to RC-36)

- `RecoveryRecord.state` gains `bound`. `tickGuardianRecoveries` moves `done` to `bound` when every Safe of the account
  shows the new owner (one Safe in this phase) and releases the owner-set lock (`operator.ts:2165`).
- `AccountContext.owners` stays the creation set (it derives the address). Paths that mean "the owners now" already read
  the chain (`homeOwnersOnChain`); the phase lists every use of `ctx.owners` and `ctx.passkey` and marks each one as
  derivation or as current owner. Two that matter: `boundOwners` for V4 and the owner-move target.
- Owner-move for V4 starts from the same signal as an added signer: the home's owners differ from the bound ones.
- Dropped at binding: `armed`, prepared transactions, the kept nonce-0 signature of a V4 remote when its owner changed.
- Worker: the session cookie holds the user and a time, renewed on use. A session older than the binding is refused
  before the renewal. Compare whole seconds: the binding is stored in milliseconds and the first new session may fall in
  the same second. Open support links of the account are spent. `second_passkeys` and `account_owner_sets` are
  rewritten from the chain's set.

## D. The file on every Safe (RC-10 to RC-15)

- `planGuardian(targets, reads, guardian)` already gives one step per Safe. The Security panel uses it for the home
  only.
- Ethereum: the Base operator relays it, with the port the second signer uses (`siblingBackup`). Monad: the Monad
  operator, through `RemotePeer`. For a V4 remote `remoteGuardian` prepare and submit exist and have no client.
- `guardianGate` stops refusing when each other Safe has a relay that can take the guardian. State `guardian` becomes a
  list per Safe, read back from the chain.
- A sibling set up after the file: the guardian calls go in the same Safe transaction as the sibling's own set-up, so no
  money reaches it before (RC-13). Its deployment without that transaction leaves it unfunded.

## E. The recovery on every Safe (RC-20 to RC-30)

- **Targets.** The operator lists `(chainId, safe)` for the account from its own state and the chain: home, Ethereum
  sibling, design-C Safe, V4 remote. Undeployed ones are not targets.
- **Text.** `recoveryRequestMessage` replaces the account and chain-id lines by one line per target. The browser builds
  it from the same list it shows.
- **Prepare.** The Worker asks for one prepare per target: Base and Ethereum at the Base operator, Monad through the
  peer. Each answers with its nonce and hash. The Worker recomputes each hash, as `routes.ts:65-72` does for one.
- **Sign.** The browser signs the text and every hash with the file's key in one step.
- **Preflight, then send.** Every target runs `checked` and an `eth_call` of its request. Only when all pass, each
  operator stores its record with the signed request and sends. `GuardianRecoveryRelay` is already one per chain; an
  attempt id ties the records.
- **Retry.** A record in `sending` keeps its signed request and sends it again when its transaction is pending nowhere.
  It replaces the retry that asks for the file again.
- **Cancel.** `prepareCancelRecovery` takes a target. The banner lists the Safes with a request waiting
  (`recovery-watch.ts` already reads each chain) and runs the cancels one after another.
- **Stop on a cancel.** The operator that sees it tells the others through the peer. Each finalize first asks for the
  state of the attempt on the home, and an answer it cannot get means it does not finalize in that pass.
- **Finalize.** Home, then the rest. A follower finalizes only after it read the home's owners on Base as the new proxy.
- **Reads.** A decision that ends a state (cancelled, done, bound) uses a finalized block and, on Monad, two providers
  that agree: the rule #592 settled for signer removal.

## F. Screens and the static page

- Entry on the sign-in card, account, file, new passkey, waiting screen (the flow proposed in #497). The new passkey is
  made from a direct tap; everything it needs is fetched before (Safari's user-gesture rule).
- The progress of one attempt is one screen: the date, then one line per network.
- `scripts/walkaway/recover.html`: static, no Mamoru endpoint. It reads the Safes over a public RPC, opens the file in
  the page, signs, sends from the person's wallet and finalizes later. It shares its code with
  `packages/account/guardian`.

## Data

- No new table for A and C. D adds the per-Safe state of the file. E adds the attempt id and targets to
  `guardian_recovery_challenges`. One D1 migration per phase that needs it, additive.
- Operator state: new optional fields, read by the previous version without harm (it keeps the lock).

## Deploy order

Monad operator, then Base operator, then Worker, as for #508. An older Worker sends no `credentialId` and keeps working.
An older operator refuses a targeted request, so the Worker offers it only when both report the capability.
