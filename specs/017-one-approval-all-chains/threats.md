# 017: Threat model delta

What changes when one approval acts on every chain. The engine's own bounds (spec 010, "Threat model (A1)") do not
change. The risk of each dependency is in [`dependencies.md`](dependencies.md).

## The one new shared risk

A bug in `MamoruOwnerOps` that lets a forged or replayed authorization through gives an attacker owner calls on every
account that enabled the module. Adding an owner is full control. This is the risk the rest of the spec is sized
around:

- The module is small: one entry point, the operations of OA-09, one nonce per Safe, no admin.
- The owner check is the Safe's own (`checkSignatures`), not new signature code.
- The fork suite ([`scenarios.md`](scenarios.md)) covers every refusal before any mainnet deploy.
- Two independent reviews and one external audit before mainnet (tasks T7).
- Rollout per account behind an `/ops` flag; the first accounts are the team's own.
- Any Safe can drop the module with an ordinary owner transaction (`disableModule`), one approval per chain, with
  Mamoru off.

## Threats, today and with the module

| Threat | Today | With the module | Mitigation |
|---|---|---|---|
| Leaked owner key (threshold 1) | controls every Safe; signs once per chain | the same control with one signature | none new; the delta is speed, not power. A higher threshold keeps one approval per extra signer |
| Leaked guardian (recovery file) | starts a recovery on every chain; the owner must cancel on each within 7 days, and the app cancels on Base only | one approval cancels on every chain | cancel is in OA-09; ops alert on any recovery that starts |
| Compromised front | can ask for a harmful owner transaction, one prompt per chain | one prompt reaches every chain | the Worker rebuilds the operation from its typed arguments and compares before it accepts a signature (as `checkBuilt` does today); wallet owners see the action, the owner and, for engine changes, the session keys and policy contracts in typed fields (OA-25); a passkey shows no content, as today |
| Compromised Worker | can build and accept a harmful operation | the same, on every chain | wallet owners still see the typed fields; sessions must use the pinned OwnableValidator (OA-25); ops alert on any module execution whose digest is not in the operation record; a passkey owner relies on the app, as today |
| Post-dated authorization | n/a | a compromised front can set `issuedAt` in the future so the window opens later | the window is at most 24 hours wide (OA-06); the app shows `validUntil`; raising the module nonce voids it (OA-08) |
| Engine change signed blind | the owner signs a Safe tx hash | a passkey signs a digest; a wallet sees the session keys and policy contracts, while policy init data and action targets stay inside `sessionsHash` | the module refuses a session outside the signed keys and policies, with another validator, or with a threshold other than 1 (OA-25a) |
| A pending set-engine after an ordinary Stop | n/a | a set-engine authorization signed before a Stop sent outside the module could start the engine again | every Stop outside the module also raises the module nonce (OA-28) |
| A new sibling for an account whose owners changed | a sibling is deployed with the original initializer | the same | the original owners own it at deployment; if any original owner was removed, the sibling is not deployed (plan, "V4 and owner changes") |
| Re-entry through a policy or a Safe guard during a leg | n/a | refused | `execute` is non-reentrant (OA-24) |
| Forged or altered authorization | n/a | refused | OA-02 to OA-05: Safe owner check, domain bound to the module, legs bound to chain and Safe, arguments in typed fields |
| Replay on another chain, Safe or later | n/a | refused | leg (chain id, Safe), module nonce, expiry, owner state |
| Replay after a recovery or any owner change | n/a | refused | owner state in the signed message (OA-04) |
| Replay by index that hits another owner (Coinbase H-01) | n/a | refused | the owner is named, `prevOwner` is found on chain, and the starting state is signed |
| Partial completion | each chain is its own prompt | one authorization, legs land at different times | per-leg record (OA-17); a removed signer is not shown removed while it owns any Safe of the account (OA-18); a leg that misses its hour needs a new approval for that leg only |
| Owner sets differ between chains | possible | a leg runs only from the signed state | divergent Safes get one per-chain fix before joining an operation; V4 already refuses to bridge between them |
| Stop misses a session | Stop reaches Base only (#604) | each Stop leg removes every live session SmartSession lists for the Safe | done only when every chain reads back no live session (OA-31); the leg also revokes ENABLE signatures; a V4 remote gets its own transaction on the same screen (OA-29) |
| Signed but unsent ENABLE payload | production keeps none (`no-enable-mode.test.ts`) | still none; Stop revokes anyway | OA-13 |
| Same key counted twice at threshold 2 | possible with the shared signer and a factory signer | refused | OA-15 |
| Two passkeys in one synced provider | one compromise domain | unchanged | the two-method rule asks for a wallet or the recovery file as the other method |
| Wallet shows a hash, not the operation | wallets show the Safe tx hash fields | wallets show the typed operation | T5 checks MetaMask, Rabby and Coinbase Wallet; a hardware wallet that cannot render nested typed data blind-signs, as with Safe today |
| Griefing the relayer | n/a | a leg only spends gas if it succeeds in simulation; the module nonce moves only on success | relayer simulates first; the Worker limits preparations per account |
| Operator withholds a leg | n/a | the owner submits it | export (OA-22) |

## What the owner keeps

- The Safe's own owner path. Every operation in OA-09 can still be done with ordinary Safe transactions, one per chain.
- Removing the module, with Mamoru off.
- Raising the module nonce, which voids pending authorizations on that chain (OA-08).

## Accepted residual risk, stated in the app

- One approval now reaches every chain. A harmful approval, from a compromised front, also reaches every chain.
- A compromised passkey controls every Safe until it is removed, as today (spec 010, I4).
