// otto/mamoru#618 (spec 020): `70 / 30`, one of the two strategies an owner can choose (spec 019). 70 % in the Stable vaults
// of v8 and 30 % cbBTC held on the Safe. The weights are all Stable: the held token is apart (`hold`), so no price move
// makes a weight drift and nothing rebalances it. The pools of v8 stay at 0, only to be left.
//
// An account reaches it only by choosing the strategy, with one signature. It is not an update of v8: the operator's
// v4Target never offers it and a Start never picks it (HB-03).
//
// Grants: no mint and no increase in any pool. The USDC approval of the hold pool leaves an allowance on the router that
// every session shares, so the WETH/USDC exit keeps the UniActionPolicy rules that hold its swap to WETH -> USDC (as v7's
// USDC/cbBTC exit): under MamoruActionPolicyV3 alone a leaked key could spend that allowance on WETH. USDC/USDT stays on V3
// alone, as v7 and v8: at its anchored price a swap either way moves no value out.
import { vaultSupplyGrant } from './grants.ts'
import { V7_VAULTS } from './policies-v7.ts'
import { conservadorLiveV8, V8_POOLS, V8_USAGE, V8_VAULT_USAGE } from './policies-v8.ts'
import type { PolicyVersion } from './types.ts'
import { exitOnlyV3Grant, exitOnlyV5Grant, holdV3Grant, v4CapFormulas, type V4PoolSpec } from './v4-grants.ts'

/** The share of the money placed that is held as cbBTC, and the share of the cap its budget is sized with. */
const HOLD_SHARE_BPS = 3000

/** The pools of v8, with USDC/cbBTC at the held share: 2x of it a day and 10x per approval, buys and sells together. */
export const V9_POOLS = {
  ...V8_POOLS,
  btc: { ...V8_POOLS.btc, capShareBps: HOLD_SHARE_BPS },
} as const satisfies Record<string, V4PoolSpec>

export const conservadorLiveV9: PolicyVersion = {
  ...conservadorLiveV8,
  policyId: 'conservador-live-v9',
  version: '0.1.0',
  buckets: [
    { id: 'stables', preference: 10_000, pools: [], vaults: [...V7_VAULTS] },
    { id: 'risk', preference: 0, pools: ['pool:WETH/USDC/3000'] },
    { id: 'btc-usdc', preference: 0, pools: ['pool:USDC/cbBTC/500'] },
    // Held until the account opts in to its exit, as v7 and v8.
    { id: 'stables-lp', preference: 0, pools: ['pool:USDC/USDT/100'], exitOptIn: true },
  ],
  hold: { token: 'cbBTC', pool: 'pool:USDC/cbBTC/500', shareBps: HOLD_SHARE_BPS },
  session: {
    ...conservadorLiveV8.session,
    caps: [...v4CapFormulas('stables', V9_POOLS.stables), ...v4CapFormulas('risk', V9_POOLS.balance), ...v4CapFormulas('btc', V9_POOLS.btc)],
    grants: [
      ...V7_VAULTS.map((vault) => vaultSupplyGrant({ vault }, V8_VAULT_USAGE)),
      exitOnlyV5Grant(V9_POOLS.balance, V8_USAGE.manageAny),
      exitOnlyV3Grant(V9_POOLS.stables, V8_USAGE),
      holdV3Grant(V9_POOLS.btc, V8_USAGE),
    ],
  },
}

/** Fork-only twin of conservadorLiveV9. */
export const conservadorLabV9: PolicyVersion = { ...conservadorLiveV9, policyId: 'conservador-lab-v9', chain: 'fork' }

/** The policies whose accounts can choose it (spec 019 ST-02): the ones with Stable in vaults, and their lab twins. */
export const V9_CHOSEN_FROM: ReadonlySet<string> = new Set(['v7', 'v8', 'v10'].flatMap((v) => [`conservador-live-${v}`, `conservador-lab-${v}`]))
