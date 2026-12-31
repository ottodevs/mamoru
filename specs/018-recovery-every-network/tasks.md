# 018: Tasks

In order. Each one is a pull request of about 12 files or fewer; T1 and T5 may be two or more. None turns a flag on or
touches the live operator. Review: one independent reviewer per round, two of different families for T1 to T5 (they
touch who can sign, sign in or recover), recorded with `bun run verdict`.

- **T0 Signer factory on Monad.** RC-05. Accepts: the address has code with the pinned hash. The coordinator, not a
  pull request, runs the existing plan (`packages/scenarios/monad/webauthn-factory-cli.ts`) with the owner's GO; then
  the Monad registry pins it and the prestate is refreshed. Must not: send anything from this spec's branch.
- **T1 The approving signer.** RC-01, RC-03 to RC-06. RCS-01 to RCS-06, RCS-08, RCS-09, RCS-11, RCS-16.
  `packages/account/live`, `packages/account/passkey-owner`, `packages/domain`, and the operator's call sites (plan,
  A). Behind `approve_any_passkey`, off; the cancel of a recovery behind `second_passkey_live` alone (RC-26, RC-50).
  Must not: change what the creation passkey signs, or trust an owner address from a request.
- **T2 Sign in and approve with a second passkey.** RC-02, RC-07 to RC-09. RCS-07, RCS-10, RCS-12 to RCS-15,
  RCS-62, RCS-63, RCS-72 to RCS-74. First the
  two passkey findings of #592, as a pull request of their own; then sign-in, `session_epoch`, `signOwnerTx` and
  the list per network in `GET .../guardian`. All of it behind `second_passkey_live`, off until the first gate. Must not: tell an unknown credential
  from a wrong one.
- **T3 Home ready and bound.** RC-31 to RC-34, RC-38, and of RC-40 the refusal: on a network with no Safe yet the lost
  passkey approves nothing and no Safe is set up from the old owners. RCS-30, RCS-44 to RCS-46, RCS-55, RCS-56,
  RCS-65 to RCS-69. The states, the lock, the message to the Worker, the sessions and what is dropped. Accounts with one Safe. Must
  not: change `ctx.owners` or `ctx.passkey`, or let the Worker bind by itself.
- **T4 The file on every Safe.** RC-10 to RC-15. RCS-20 to RCS-28. Relay on Ethereum and Monad, the client of the V4
  remote's routes, the end of the refusals in `guardianGate`. Offered to no account before T5, and on Monad not before
  T0. Must not: count a partial set-up, or take the recovery away from an account that has it.
- **T5 The recovery on every Safe.** RC-20 to RC-23, RC-25 to RC-28, RC-30 to RC-32, RC-35 to RC-37, RC-40 (the set-up
  that holds the guardian, deployed and recovered before any money), RC-41.
  RCS-31 to RCS-43, RCS-47 to RCS-49, RCS-51 to RCS-54, RCS-57 to RCS-59. Three pull requests: records and relays per
  target; the start (proof, targets, sign, stage, send); cancel, finalize and one Safe alone. Must not: send on one
  network before all are checked and stored, or finalize on a message instead of a read.
- **T6 Screens.** RC-52, RC-24, RC-27, RC-28, RC-37, RC-41. RCS-60. Starts when the mockup is agreed; copy in English
  and Spanish, checked by the product lead.
- **T7 Static page and linking back.** RC-51. RCS-50.
- **T8 Gates and pilot.** RC-50. RCS-61. First gate: the audit of T1 and T2 under #498, then `second_passkey_live`,
  which stays on, and `approve_any_passkey` for the team's accounts, then everyone. Second gate: the audit of T3 to T7
  and the checklist of #497, then `guardian_recovery`: first for accounts named by their key; then, with
  `RECOVERS_EVERY_SAFE` true on every operator, for the team's accounts and everyone. Until that constant is true one node
  can take a guardian off the record (plan, section D). Must not: turn either on in production without the owner's GO, or
  open `guardian_recovery` to an account that is not named while the constant is false.

T1 and T2 ship to production with their flag off and do not wait for the rest: they do not depend on the file. T3 closes
the gap that makes today's recovery useless on Base. T1 to T3 do not wait for spec 017.
