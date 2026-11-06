# V3 Monad return check (HT9, HRV-S14), 2026-11-06

Ticket: otto/mamoru#107. Read-only. No transaction sent, no state written.

## Question

Do the live accounts' Monad remote Safes carry a session grant that allows a CCTP bridge-out Monad to Base?

## Method

1. Code: `liveWmonUsdcMonadV6` (`packages/policy/src/policies-monad.ts`) has `session.grants = [manageAnyV3Only(growth pool)]`. Its `session.caps` are the two budget formulas only. No `bridgeOutGrant` is in it. `bridgeOutGrant` is used by `policies-v6.ts` (the Base side, destination Monad), not by the Monad policy.
2. Operator state (`accounts.json`, read only): every active account with `remote` has `remote.spec.policyId = live-wmon-usdc-monad-v6`, `remote.chainId = 143`, `remote.ready = true`, and exactly one entry in `remote.permissionIds`. One policy grant, one permissionId: there is no second session.
3. Chain: `SmartSession.isPermissionEnabled(permissionId, remoteSafe)` on Monad (chain 143, public RPC) for each permissionId. All return `true`: the one session exists and is enabled, and it is the manage-any one.

## Result

| Account (8) | Policy (remote spec) | Remote Safe (Monad) | Spec cap (USDC) | permissionIds | enabled on chain | Bridge-out on Monad |
|---|---|---|---|---|---|---|
| 5a7e001e | live-wmon-usdc-monad-v6 | 0x5a7E000000000000000000000000000000000035 | 500 | 1 | yes | no |
| 5a7e0021 | live-wmon-usdc-monad-v6 | 0x5A7e000000000000000000000000000000000034 | 500 | 1 | yes | no |
| 5a7e0026 | live-wmon-usdc-monad-v6 | 0x5a7e000000000000000000000000000000000036 | 500 | 1 | yes | no |
| 5a7e002d | live-wmon-usdc-monad-v6 | 0x5a7e000000000000000000000000000000000037 | 500 | 1 | yes | no |
| 5a7e0031 | live-wmon-usdc-monad-v6 | 0x5a7E000000000000000000000000000000000033 | 500 | 1 | yes | no |
| 5a7e0033 | live-wmon-usdc-monad-v6 | 0x5a7E00000000000000000000000000000000003A | 500 | 1 | yes | no |
| 5a7e003b | live-wmon-usdc-monad-v6 | 0x5A7e000000000000000000000000000000000042 | 500 | 1 | yes | no |
| 5a7e003f | live-wmon-usdc-monad-v6 | 0x5A7e000000000000000000000000000000000048 | 500 | 1 | yes | no |

All eight Base accounts run `conservador-live-v7`. Their remote specs are signed with `validUntil` in 2027 (1825064387 to 1825521757, unix s), so none has expired.

## Verdict

No live V3 account has a bridge-out grant on Monad. Do not build the V3 return branch: every one of them needs a renewal (the owner signs a session that includes a Monad bridge-out grant) before idle USDC on Monad can return. Per plan R4, these accounts take `DECIDE_WAIT_RENEWAL` and are listed in #107 as "needs a renewal" with this read as the evidence. A session cannot be added without the owner's signature (PRD 5.1, no contract change).

The V4 path (`askReturn`) is unaffected.
