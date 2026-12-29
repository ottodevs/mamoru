# Runbook: deploy MamoruActionPolicyV5 on Base and Monad, and switch it on (otto/mamoru#410)

Status: **not deployed**. Written with the contract; nothing below has been run against a live chain except the read-only
checks and the dry runs on forks named in "What was checked".

What it is: MamoruActionPolicyV3 with the daily budget no longer compared with the pool's depth, and each swap, mint and
increase bounded by its own price impact instead (`contracts/action-policy/SECURITY.md`, first section). V2, V3 and V4 stay
as they are; no account changes until its owner signs a new approval.

Who: the coordinator, with the owner's GO, from the relayer `0x8F7D5E4F206a91c58132b8f88c629b45d8dcb5A0` (the pinned
deployer; another sender is refused). Its key never goes in an argv, a file of the repo or a chat.

## 0. Before

- The PR is merged and two independent reviewers of the contract have said yes. This is a funds contract.
- `git status` clean, on the merged commit. `cd contracts/action-policy && ./install.sh`.
- The pins hold with this machine's compiler. They fail if the source or a setting moved; then stop.

```sh
forge test --match-path test/DeployV5.t.sol --no-match-contract Monad
forge test --match-path test/DeployV5.t.sol --match-contract Monad --fork-url https://rpc.monad.xyz
```

| Chain | Init code hash | Address |
|---|---|---|
| Base (8453) | `0xfc21eb22d1ce946af6000617aa0fa01f52d160672482860bb340d0d1a7f44f7f` | `0xACDDA9C4d7273284166740357d734095a1FE8606` |
| Monad (143) | `0xd539941460afd652117646ce4eb56b24ca182066cf9468fa17e13cc1a7036c80` | `0x246DE01BDD589ba7ea199c00A870b6dd67218001` |

- The address has no code yet, on each chain: `cast code <address> --rpc-url <chain>` prints `0x`.
- The relayer has the gas. The deployment took 6.5 million gas on a Base fork (the script's own checks included). Monad
  charges the gas **limit** and priced V4's deployment about 1.3 times higher than Base: allow for that.

## 1. Dry run, both chains (sends nothing)

```sh
export DEPLOYER=0x8F7D5E4F206a91c58132b8f88c629b45d8dcb5A0
forge script script/DeployV5.s.sol --rpc-url "$BASE_RPC_URL"  --sender $DEPLOYER
forge script script/DeployV5.s.sol --rpc-url "$MONAD_RPC_URL" --sender $DEPLOYER
```

Each prints the policy, `MamoruV5Depth` and `MamoruV3Routes`; the first is the pinned address. "init code hash moved" or
"not pinned": stop, do not edit the pins to make it pass.

## 2. Deploy: Monad first, then Base

Monad first because a Base approval can commit to a Monad Safe whose sessions name V5 there.

```sh
forge script script/DeployV5.s.sol --rpc-url "$MONAD_RPC_URL" --sender $DEPLOYER --broadcast --interactives 1
forge script script/DeployV5.s.sol --rpc-url "$BASE_RPC_URL"  --sender $DEPLOYER --broadcast --interactives 1
```

One transaction per chain when every pool already asked for 1,800 observations (they did on 29 Dec 2026), else one more
for each 500 a pool lacks.

## 3. Check each chain, live

```sh
P=<address of the chain>; RPC=<chain>
cast receipt <tx> status --rpc-url $RPC                                       # 1
cast keccak "$(cast code $P --rpc-url $RPC)"                                  # the code hash: note it, it goes in the registry
cast call $P "SMART_SESSION()(address)" --rpc-url $RPC                        # 0x00000000002B0eCfbD0496EE71e01257dA0E37DE
cast call $P "GUARDIAN()(address)" --rpc-url $RPC                             # 0xA8E6EF87e612fA5c54668Cc1fF0aC809e1321FdD
cast call $P "DEPTH()(address)" --rpc-url $RPC                                # has code; IMPACT_DIVISOR() on it is 10
cast call $P "ROUTES()(address)" --rpc-url $RPC                               # has code; vaultAsset, TOKEN_MESSENGER as V3's
```

And for every pool of the chain in the script, `cast call <pool> "slot0()(uint160,int24,uint16,uint16,uint16,uint8,bool)"`:
the **fourth** value, the observations held, is at least 1,800. V5 refuses every priced operation of a pool under it. The
code hash differs between the chains (the immutables do). Verify the sources on Sourcify.

## 4. Pin it (a normal PR)

In `packages/registry/base.json` and `monad.json`, take `MamoruActionPolicyV5` out of `undeployed` and add its entry:
`kind` `smart-sessions-policy`, `address`, `codeHash` from step 3, `role` with the date, the transaction and the block, as
MamoruActionPolicyV3's. The tests that say it is not deployed then fail and are updated in the same PR:
`packages/registry/src/registry.test.ts`, `packages/account/one-auth/one-auth.test.ts` (nothing to change if it only filters
it out), `packages/account/remote/remote.test.ts`, `apps/mamoru-operator/test/v10-operator.test.ts` and
`apps/mamoru-app/test/api/stop-reads.test.ts`.

Deploy the Worker and the operators with that commit **before** touching the flag. With the entry pinned and the flag off,
nothing is offered and no live account changes.

## 5. Switch it on, one account at a time

The flag is `per_op_depth` in /ops (D1 `ops_flags`), scoped to accounts. In scope:

| Account | What it gets |
|---|---|
| on conservador-live-v8 | the renewal to conservador-live-v10: one owner signature, v8's sessions revoked in the same transaction |
| a new one that would start on v8 (`base_v8` in scope too) | starts on v10 |
| on v2 to v7 | nothing new: v8 first, as today |
| on v9 (`70 / 30`) | nothing: v9 runs on V3 |
| whose approval creates a Safe on Monad (v6, v7) | that Safe is set up on V5 (`live-wmon-usdc-monad-v7`), with the whole bridge total as its cap |

A Safe already on Monad keeps the policy its address commits to.

1. An account of the team, alone in the scope. Approve the renewal. Check in the transaction that every action policy of
   `enableSessions` is V5's address.
2. Watch one entry, one sale and one exit of it. A refusal shows in the operator log as a failed simulation; `opRoom(safe,
   pool)` on V5 says how much one operation may be worth now, in each direction.
3. Widen the scope only after that.

## 6. Going back

- Flag off: nobody else is offered v10. Accounts already on it keep running, on V5; they are not moved back.
- To stop one account: the guardian's `pause(safe)` on **V5's** address (V3's pause does not reach an account on V5), or the
  owner's Stop.
- Do not take the registry entry out while an account runs on v10: the operator refuses to boot, naming it.
- There is no path from v10 back to v8 in the app. If one is needed, it is a new policy id on V3 and an owner signature.

## Not covered by this deployment

- `MamoruPauseGate` on Base is bound to V3. A Base policy on V5 with a `bridge-out` grant needs its own gate: `DeployPauseGate.s.sol`
  edited to name V5 with a new salt nonce, and pinned again. v10 has no bridge.
- V5 on Ethereum: Mamoru runs no V3 account there and `DeployV5.s.sol` refuses the chain.

## What was checked when this was written

29 December 2026, read-only or on forks. No transaction was sent.

- `test/DeployV5.t.sol`: V3's constructor arguments chain by chain, the pins, the refusal of any other deployer, guardian
  or nonce, and the pinned deployment itself on a Base fork (block 76,750,000) and a Monad fork (block 134,990,000).
- Neither address had code on its chain, and the four pools held 2,000 observations each (`slot0`, live).
- Not checked: the scripts' `run()` from the relayer (step 1 does it), the cost at that day's gas price, Sourcify.
