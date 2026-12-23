# 018: Tasks

In order. Each one is a pull request of about 12 files or fewer; T1 and T5 may be two. None turns a flag on, deploys or
touches the live operator. Review: one independent reviewer per round, two of different families for T1, T3 and T5
(they touch who can sign), recorded with `bun run verdict`.

- **T0 Signer factory on Monad.** RC-05. Accepts: the address has code with the pinned hash. The coordinator runs the
  existing plan (`packages/scenarios/monad/webauthn-factory-cli.ts`) with the owner's GO; then the Monad registry pins
  it and the prestate is refreshed. Must not: send anything from this spec's branch.
- **T1 The approving signer.** RC-01 to RC-06. RCS-01 to RCS-07, RCS-09, RCS-11. `packages/account/live`,
  `packages/account/passkey-owner`, `packages/domain`, and the operator's call sites (plan, A). Behind
  `approve_any_passkey`, off. Must not: change what the creation passkey signs, or trust an owner address from a request.
- **T2 Sign in and approve with a second passkey.** RC-02, RC-07, RC-08. RCS-08, RCS-10. Worker routes, `signOwnerTx`,
  `/api/me`, and the two passkey findings of #592. Must not: tell an unknown credential from a wrong one.
- **T3 Bind after a recovery.** RC-31 to RC-34, RC-36. RCS-30, RCS-44 to RCS-47. The `bound` state, the lock, the
  sessions and what is dropped. Accounts with one Safe. Must not: change `ctx.owners` or `ctx.passkey`.
- **T4 The file on every Safe.** RC-10 to RC-15. RCS-20 to RCS-25. Relay on Ethereum and Monad, the client of the V4
  remote's routes, the end of the refusals in `guardianGate`. Must not: count a partial set-up.
- **T5 The recovery on every Safe.** RC-20 to RC-30, RC-35, RC-40, RC-41. RCS-31 to RCS-43, RCS-48, RCS-49,
  RCS-51. Targets,
  text, fan-out, kept requests, cancel per Safe, finalize order. Must not: send on one network before all pass.
- **T6 Screens.** RC-52, RC-24, RC-27, RC-41. RCS-60. Starts when the mockup is agreed; copy in English and Spanish,
  checked by the product lead.
- **T7 Static page.** RC-51. RCS-50.
- **T8 Gate and pilot.** RC-50. RCS-61. The audit of #498 over T1 to T5, the checklist of #497, then the flag for the
  team's accounts, then everyone. Must not: turn it on in production without the owner's GO.

T1 and T2 can ship to production before the rest: they do not depend on the file. T3 closes the gap that makes today's
recovery useless on Base. T1 to T3 do not wait for spec 017.
