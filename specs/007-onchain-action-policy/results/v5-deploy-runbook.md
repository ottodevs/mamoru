# Runbook: deploy MamoruActionPolicyV5 on Base and Monad, and switch it on (otto/mamoru#410)

Status: **not deployed**. Written with the contract; nothing below has been run against a live chain except the read-only
checks and the dry runs on forks named in "What was checked".

What it is: MamoruActionPolicyV3 with the daily budget no longer compared with the pool's depth. Each swap, mint and
increase is bounded by its own price impact, and what an account buys in half an hour by the depth of the band
(`contracts/action-policy/SECURITY.md`, first section, with what it gives up). V2, V3 and V4 stay as they are; no account
changes until its owner signs a new approval.

Who: the coordinator, with the owner's GO, from the relayer `0x8F7D5E4F206a91c58132b8f88c629b45d8dcb5A0` (the pinned
deployer; another sender is refused). Its key never goes in an argv, a file of the repo or a chat.

## 0. Before

- The PR is merged and two independent reviewers of the contract have said yes. This is a funds contract.
- `git status` clean, on the merged commit. `cd contracts/action-policy && ./install.sh`.
- The pins hold with this machine's compiler. They fail if the source, a setting, the pools, the resolver or a vault's
  asset moved; then stop.

```sh
export BASE_FORK_RPC_URL=<a node the live operator does not use>              # the default is one it falls back to
export MONAD_FORK_RPC_URL=<the same, on Monad>
forge test --match-path test/DeployV5.t.sol --no-match-contract Monad
FOUNDRY_ETH_RPC_URL=$MONAD_FORK_RPC_URL forge test --match-path test/DeployV5.t.sol --match-contract Monad
```

| Chain | Init code hash | Address |
|---|---|---|
| Base (8453) | `0x0d8b09be91728e3117a6d7e2279297c8e89b58f327033e7cc98d17d0f977ea05` | `0x2B34c4A22BD193703CF81A5563bB5f8Adf6D197a` |
| Monad (143) | `0xdea1270ff1eec17066f72c1605f9136684001dc5879328998b620e6b02713229` | `0xd5AC3a115b1b609346BC9f84B64F578E9C81F21b` |

- The address has no code yet, on each chain: `cast code <address> --rpc-url <chain>` prints `0x`.
- The relayer has the gas. The deployment took 7.0 million gas on a Base fork (the script's own checks included). Monad
  charges the gas **limit** and priced V4's deployment about 1.3 times higher than Base: allow for that.

## 1. Dry run, both chains (sends nothing)

```sh
export DEPLOYER=0x8F7D5E4F206a91c58132b8f88c629b45d8dcb5A0
forge script script/DeployV5.s.sol --rpc-url "$BASE_RPC_URL"  --sender $DEPLOYER
forge script script/DeployV5.s.sol --rpc-url "$MONAD_RPC_URL" --sender $DEPLOYER
```

Each prints every pool with the observations it holds and was asked for, then the policy, `MamoruV5Depth` and
`MamoruV3Routes`; the policy is the pinned address. "moved" or "not pinned": stop, do not edit the pins to make it pass.

## 2. Deploy: Monad first, then Base

Monad first because a Base approval can commit to a Monad Safe whose sessions name V5 there.

```sh
forge script script/DeployV5.s.sol --rpc-url "$MONAD_RPC_URL" --sender $DEPLOYER --broadcast --interactives 1
forge script script/DeployV5.s.sol --rpc-url "$BASE_RPC_URL"  --sender $DEPLOYER --broadcast --interactives 1
```

One transaction per chain when every pool was already asked for 2,000 observations (all four were on 29 Dec 2026), else one
more for each 500 a pool lacks. **If it stops half way, run the same command again**: a policy that is there is checked and
skipped, and the pools that are left are raised.

## 3. Check each chain, live

```sh
forge script script/DeployV5.s.sol --sig 'verify()' --rpc-url "$MONAD_RPC_URL"
forge script script/DeployV5.s.sol --sig 'verify()' --rpc-url "$BASE_RPC_URL"
```

It sends nothing. It reads the live chain: the policy at the pinned address, its record in the registry, every constructor
argument, `IMPACT_DIVISOR` 10, each vault's asset, and that every pool **holds** over 1,800 observations.

"a pool's ring has not grown yet": the pool was asked for the slots and has not reached its last old one. It takes up to as
many swaps that change the tick as the ring had slots (hours in a busy pool, days in a quiet one). Until then V5 refuses
every buy and mint there, and lets exits through. Do not go on to step 5 for that chain; run `verify()` again later.

```sh
P=<address of the chain>; RPC=<chain>
cast receipt <tx> status --rpc-url $RPC                                       # 1
cast keccak "$(cast code $P --rpc-url $RPC)"                                  # the code hash: note it, it goes in the registry
```

The code hash differs between the chains (the immutables do). Verify the sources on Sourcify.

## 4. Pin it (a normal PR)

In `packages/registry/base.json` and `monad.json`, take `MamoruActionPolicyV5` out of `undeployed` and add its entry:
`kind` `smart-sessions-policy`, `address`, `codeHash` from step 3, `role` with the date, the transaction and the block, as
MamoruActionPolicyV3's. The tests that say it is not deployed then fail and are updated in the same PR:
`packages/registry/src/registry.test.ts`, `packages/account/one-auth/one-auth.test.ts` (nothing to change if it only filters
it out), `packages/account/remote/remote.test.ts`, `apps/mamoru-operator/test/v10-operator.test.ts` and
`apps/mamoru-app/test/api/stop-reads.test.ts`.

Deploy the Worker and the operators with that commit **before** touching the flag. With the entry pinned and the flag off,
nothing is offered and no live account changes. The Worker too: it reads a guardian's pause on the policy of the session that
SmartSession has enabled (`stop-reads.ts`), and an older one would keep asking V3 for an account on V5.

## 5. Switch it on, one account at a time

The flag is `per_op_depth` in /ops (D1 `ops_flags`), scoped to accounts. In scope:

| Account | What it gets |
|---|---|
| on conservador-live-v8 | the renewal to conservador-live-v10: one owner signature, v8's sessions revoked in the same transaction |
| a new one that would start on v8 (`base_v8` in scope too) | starts on v10 |
| on v2 to v7 | nothing new: v8 first, as today |
| on v9 (`70 / 30`) | nothing: v9 runs on V3 |
| whose approval creates a Safe on Monad (v6, v7) | that Safe is set up on V5 (`live-wmon-usdc-monad-v7`): a budget of 1.5 x its cap refilled over 2 days, 10 x in all. Its cap is the bridge total, or the pool's depth over the band divided by 1.5 when that is less |

A Safe already on Monad keeps the policy its address commits to.

1. An account of the team, alone in the scope. Approve the renewal.
2. In that transaction: every action policy of `enableSessions` is V5's address, and there is a `removeSession` for **every**
   permission the account had. The operator refuses to prepare the approval otherwise (`STOP_FIRST`), and says so in the log. Then
   on chain, `getPermissionIDs(<safe>)` on SmartSession lists the new ones only. One left on V3 would keep V3's budget
   beside V5's.
3. The budget starts full on V5 whatever V3's had spent: for that day the account has what was left on V3 before, and a
   whole one after. Move no account the same day its key is in doubt.
4. Watch one entry, one sale and one exit of it. A refusal shows in the operator log as a failed simulation; `opRoom(safe,
   pool)` on V5 says how much one operation may be worth now (USDC units: token0 sold, token1 sold, mint), and
   `opRoomOrRevert` why it is 0. A thin pool takes an entry in several operations: that is not a failure.
5. Widen the scope only after that.

## 6. Going back

- Flag off: nobody else is offered v10. Accounts already on it keep running, on V5; they are not moved back.
- To stop one account: the guardian's `pause(safe)` on **V5's** address (V3's pause does not reach an account on V5), or the
  owner's Stop. The repo has no script for the pause, on V3 either: it is one transaction from the guardian's key.
- Do not take the registry entry out while an account runs on v10: the operator refuses to boot, naming it.
- There is no path from v10 back to v8 in the app. If one is needed, it is a new policy id on V3 and an owner signature.

## Not covered by this deployment

- `MamoruPauseGate` on Base is bound to V3. A Base policy on V5 with a `bridge-out` grant needs its own gate: `DeployPauseGate.s.sol`
  edited to name V5 with a new salt nonce, and pinned again; and the policy has to say which policy its gate reads
  (`pauseGateOf`, as read on chain), or no approval is built. v10 has no bridge.
- V5 on Ethereum: Mamoru runs no V3 account there and `DeployV5.s.sol` refuses the chain.

## What was checked when this was written

29 December 2026, read-only or on forks. No transaction was sent.

- `test/DeployV5.t.sol`: V3's constructor arguments chain by chain, the pins (pools, resolver and vault assets in them), the
  refusal of any other deployer, guardian or nonce, a second run, a run that goes on after a partial one, `verify()`, and
  the pinned deployment itself on a Base fork (block 76,750,000) and a Monad fork (block 134,990,000).
- The four pools hold 2,000 observations each. WMON/USDC held 1,800 until about block 131.27M: V5 would have refused every
  entry there then.
- Not checked: the scripts' `run()` from the relayer (step 1 does it), the cost at that day's gas price, Sourcify.
