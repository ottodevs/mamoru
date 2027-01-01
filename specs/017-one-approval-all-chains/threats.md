# 017: Threat model delta

What changes when one approval acts on every chain. The engine's own bounds (spec 010, "Threat model (A1)") do not
change. The risk of each dependency is in [`dependencies.md`](dependencies.md).

## The one new shared risk

A bug in `Safe7579MultiChainValidator` that lets a forged or replayed approval through gives an attacker any call on every
account that installed it. This is the risk the rest of the spec is sized around:

- The validator is small: 4.4 KB, one entry point, `revokeAll` and its check, one epoch and one count per account as storage,
  no admin.
- The owner check is the Safe's own (`checkSignatures`); replay and the window are the EntryPoint's. Neither is new code.
- The fork suite covers every refusal, and each check in the contract has a test that fails without it
  (`results/t2-validator-forks.md`).
- Two independent reviews and one external audit before mainnet (tasks T7).
- Rollout per account behind an `/ops` flag; the first accounts are the team's own.
- Any Safe can take the validator out with an ordinary owner transaction, one approval per chain, with Mamoru off.

## Threats, today and with the validator

| Threat | Today | With the validator | Mitigation |
|---|---|---|---|
| Leaked owner key (threshold 1) | controls every Safe; signs once per chain | the same control with one signature | none new; the delta is speed, not power. A higher threshold keeps one approval per extra signer |
| Leaked guardian (recovery file) | starts a recovery on every chain; the owner must cancel on each within 7 days, and the app cancels on Base only | one approval cancels on every chain | a cancel is one of the operations; ops alert on any recovery that starts |
| Compromised front | can ask for a harmful owner transaction, one prompt per chain | one prompt reaches every chain, with any call in it, and neither a passkey nor a wallet shows which | the Worker rebuilds every leaf from the typed arguments and compares the root before it accepts a signature (OA-32), as `checkBuilt` does today. That stops the relayer, not an attacker who sends the operation alone: the front itself stays the thing to protect |
| Compromised Worker | can build and accept a harmful operation | the same, on every chain | the app rebuilds every leaf with its own reads (OA-32), which helps only while the Worker does not serve a changed app; ops alert on any approval whose root is not in the operation record |
| A harmful leaf hidden for another chain | n/a | each chain sees only its own leaf, so nothing on Base shows a bad Monad leaf (Candide's K-02) | the app and the Worker rebuild every leaf, not only the count or the first (OA-32) |
| A hidden tree: one blind prompt signs an operation for each of the next nonces, in a window months away | n/a: a Safe transaction hash is one transaction at one nonce | the next operation on a chain, or `revokeAll`, ends all of it there, whatever its nonces or dates; until then it is good. Raising the nonce alone does not end it. Exception: a tree signed when the next epoch was already known (after a "failed, approve again" prompt, or one block before a `revokeAll`) ends with the operation or `revokeAll` after that one | the epoch (OA-08), `revokeAll` in every other owner transaction (OA-35). Not ended: a chain nothing has touched since, and a chain where the account does not exist yet (spec, "How an approval ends"). After a front compromise, `revokeAll` on every chain from a clean path (plan, "Flow") |
| The signed bytes are public after the first leg | a Safe signature is public once it lands, and spent | anyone can rebuild and land the other legs, as signed, until the window ends; or land one that fails and spend it | nothing in them can be changed (OA-03a); the app simulates all before it sends one, sends them together, and asks again for a chain whose leg was spent (OA-36) |
| A leg that creates its account, after someone else created it | n/a | anyone can create the Safe through the factory; the leg then fails (`AA10`) and takes nothing | a new approval for that chain |
| Post-dated approval | n/a | a compromised front can set `validAfter` in the future: the window limits its width, not its date | ended by the epoch like any other (OA-08); the Worker refuses a window that does not start now (OA-06) |
| Engine change signed blind | the owner signs a Safe tx hash | the owner signs a root | the Worker checks the sessions and policies of the batch off chain, as today (`checkBuilt`) |
| A pending set-engine after an ordinary Stop | n/a | a set-engine approval signed before a Stop sent another way could start the engine again | every such Stop also calls `revokeAll` (OA-28, OA-35), with the exception of the hidden tree's row |
| One bundle: a stranger sends an operation of their own that runs the owner's ordinary Stop, and after it a pending leg that is already validated | n/a | the EntryPoint validates both first, so the leg would start the engine after the Stop, or undo an owner change or an uninstall | the first call of every operation the app builds reverts after a `revokeAll` (OA-38). This gives nobody a new authority. A hidden leg that leaves the call out keeps the ability it had: it can still run after the Stop and put back what the Stop cleared |
| A leg the app built lands just before an ordinary Stop, in the same bundle or in the transaction before | n/a | it runs: a set-engine starts sessions that the Stop, built earlier, does not list; an owner it adds stays | the contract cannot stop it. The ordinary Stop also removes the session ids of every pending set-engine (OA-28, T3); the app reads back sessions and owners before it reports anything (OA-23, OA-31) |
| The same bundle with a recovery, or with an owner change or an uninstall made in another app | n/a | none of them raises the count, so a leg validated before it runs after it | recovery: while one waits on any chain, the app asks for no approval but its cancel, and only where the recovery delay is longer than `MAX_WINDOW`, checked per chain (OA-04b). Another app's owner change or uninstall: accepted |
| A cancel validated before a finalize and run after it, in one bundle | n/a | the one leg the app may have open then | it holds only calls that revert once no request exists (OA-04b; T3 proves it on the deployed module) |
| What a key signed before a recovery made it an owner | n/a | good once the key is an owner: a recovery changes no epoch | the first owner transaction after a recovery calls `revokeAll` (OA-04b, OA-35). It protects from when it runs: anyone can finalize, and land such an operation right after |
| An operation signed for epoch 0 lands on an account made without an approval, before its first `revokeAll` | n/a | it can add an owner, a module or a validator that stays | the app reads back owners, modules, validators and fallback handler after that `revokeAll`, before money goes there (OA-35) |
| A session, or any Safe module, that calls the validator for the account | n/a | `revokeAll` voids a pending Stop; `validateUserOp` spends an approval without running it | `checkBuilt` refuses it in sessions and policies; for modules the control is the list the app installs, and an account with another module gets no approvals (OA-39) |
| A `revokeAll` that revokes nothing | n/a | a `DELEGATECALL`, or a call to an address with no code, succeeds | the Worker checks that it is a `CALL` to a validator with code (OA-35) |
| A pending leg lands before a Stop that came through an approval | n/a | it takes the Stop's nonce, and the Stop fails | the operator is already paused (OA-30); the Stop goes again as an ordinary Safe transaction (OA-28) |
| A new sibling for an account whose owners changed | a sibling is deployed with the original initializer | the same | the original owners own it at deployment; if any original owner was removed, the sibling is not deployed (plan, "V4 and owner changes") |
| Re-entry through a policy or a Safe guard during a leg | as for sessions | the same | the EntryPoint's `handleOps` is non-reentrant. In validation Safe7579 uses `CALL` from the Safe twice: to the validator, and to the EntryPoint for the prefund when the operation has a fee (ours has none). The validator only reads (`checkSignatures` is a static call) and writes its own epoch. During the calls it answers `requireNotRevoked`, which only reads |
| Forged or altered approval | n/a | refused | OA-02 to OA-03a: the Safe's owner check, a domain bound to the validator, a leaf that covers the whole operation |
| Replay on another chain, Safe or later | n/a | refused | the leaf holds the account and the chain id; EntryPoint nonce; window |
| Pending approval of an owner who stays, after an owner change by another path | n/a | good until the epoch changes; r1 refused it | an owner change by Safe transaction calls `revokeAll` (OA-35). After a recovery, the owners it removed cannot approve any more; one it keeps can, until the `revokeAll` that follows (OA-04b) |
| An approval signed before the validator was installed, or before it was uninstalled | n/a | the epoch is 0 before the first install and survives an uninstall, so a bare install would bring it back | the install batch calls `revokeAll` first (OA-35) |
| An adapter hook that replaces the operation's hash before the validator sees it | n/a | not possible in Safe7579 v1.0.0, which has no such hooks | assumption pinned in OA-37 |
| The install batch leaves other attesters than before | as in any owner transaction | the same | the Worker compares registry, attesters and threshold (plan, "Installing the validator") |
| Replay by index that hits another owner (Coinbase H-01) | n/a | refused | each leaf names the owner and its `prevOwner` on that chain; a list that changed makes the call fail (OA-07) |
| Partial completion | each chain is its own prompt | one approval, legs land at different times | per-leg record (OA-17); a removed signer is not shown removed while it owns any Safe of the account (OA-18); a leg that misses its hour needs a new approval for that leg only |
| Owner sets differ between chains | possible | allowed: each chain has its own calldata, checked by its own owners | the app shows a signer as added or removed only when every chain says so (OA-18); V4 already refuses to bridge between divergent Safes |
| Stop misses a session | Stop reaches Base only (#604) | each Stop leg removes every live session SmartSession lists for the Safe | done only when every chain reads back no live session (OA-31); the leg also revokes ENABLE signatures; a V4 remote gets its own transaction on the same screen (OA-29) |
| Signed but unsent ENABLE payload | production keeps none (`no-enable-mode.test.ts`) | still none; Stop revokes anyway | OA-13 |
| Same key counted twice at threshold 2 | possible with the shared signer and a factory signer | refused | OA-15 |
| Two passkeys in one synced provider | one compromise domain | unchanged | the two-method rule asks for a wallet or the recovery file as the other method |
| Wallet shows a hash, not the operation | wallets show the Safe tx hash fields | wallets show a root and a window: blind | given up in r2 (spec, "What r2 replaces"); the app shows the operation; T5 records what each wallet displays |
| Griefing the relayer | n/a | a copy of the operation sent first makes the relayer's revert, and its gas is lost, with every other account in that bundle; the owner's change still lands. Padding inside a contract signature makes validation dearer, up to the signed limit (Candide's K-01) | the relayer simulates first and sends one account per `handleOps`, or the rest again (OA-36); the Worker limits preparations per account; the account never pays |
| Griefing the owner: a sender that gives too little gas | n/a | the EntryPoint reverts the whole transaction, so the nonce is not spent | fork test |
| Self-attestation blocked by a hostile resolver | possible for a new policy | the same | the install batch does not use the registry (plan, "Installing the validator") |
| Operator withholds a leg | n/a | the owner submits it | export (OA-22) |

## What the owner keeps

- The Safe's own owner path. Every owner operation can still be done with ordinary Safe transactions, one per chain.
- Taking the validator out, with Mamoru off.
- `revokeAll`, which ends every pending approval on that chain, with the one exception of OA-08.

## Accepted residual risk, stated in the app

- Between a blind prompt and the next owner operation on a chain, whatever was hidden in the prompt works there, the same day
  or on any later day its window names. If the hidden part was signed when the next epoch was already known (the front said
  "it failed, approve again"), it lasts until the owner operation after that one.
- One approval now reaches every chain. A harmful approval, from a compromised front, also reaches every chain.
- A compromised passkey controls every Safe until it is removed, as today (spec 010, I4).
