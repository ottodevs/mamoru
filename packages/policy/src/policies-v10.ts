// otto/mamoru#410: v8 on MamoruActionPolicyV5. Same buckets, grants, caps and usage; only the contract the grants name
// changes, and with it what bounds a trade: V5 measures each swap or mint against the pool's own depth (at most a tenth of
// the band, `impactTicks`), and the daily budget no longer has to fit the pool's depth at that instant, as V3 asks.
//
// Off until two things are true: the chain's registry pins MamoruActionPolicyV5 and the account is in the `per_op_depth`
// scope. Then a Start that would have taken v8 takes this, and a v8 account is offered the renewal to it. v2-v7 accounts go
// to v8 first, as today: that move also ends what they have on Monad, one step at a time.
import { conservadorLiveV8 } from './policies-v8.ts'
import type { PolicyVersion } from './types.ts'

export const conservadorLiveV10: PolicyVersion = { ...conservadorLiveV8, policyId: 'conservador-live-v10', version: '0.1.0' }

/** Fork-only twin of conservadorLiveV10. */
export const conservadorLabV10: PolicyVersion = { ...conservadorLiveV10, policyId: 'conservador-lab-v10', chain: 'fork' }

/** The policies whose accounts are offered the renewal to v10: v8 and its lab twin. */
export const V10_MIGRATES_FROM: ReadonlySet<string> = new Set(['conservador-live-v8', 'conservador-lab-v8'])
