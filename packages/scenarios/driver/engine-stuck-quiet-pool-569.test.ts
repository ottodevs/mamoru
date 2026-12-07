// otto/mamoru#569, merge gate round 7 on #575: on a quiet pool nothing a harvest was decided on changes between reviews,
// so after its simulation refuses it the premise dedupe holds it without simulating again. Before the fix its streak
// stayed at one: it never became stuck, never paged, and the second position's harvest was never planned. Now each
// repeat of that premise counts as the same refusal; on the third, the first position is stuck and the review plans
// the second. `decideAndRun` is private: reached with a cast on an engine built from the prototype, like
// engine-decide-only.test.ts.
import { describe, expect, test } from 'bun:test'
import type { Observation, PositionObs } from '@mamoru/decide'
import { conservadorLabV1 } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { Engine, SIM_DISCARD_STUCK_AFTER, type ReviewResult } from './engine.ts'
import { MemoryJournal, type OpRecord } from './journal.ts'

const POOL = 'pool:USDC/cbBTC/500'
const TICK = 69_000

const position = (tokenId: bigint, collectable0: bigint): PositionObs => ({ tokenId, pool: POOL, tickLower: TICK - 1000, tickUpper: TICK + 1010, liquidity: 10n ** 12n, collectable0, collectable1: 9_000n, principalOwed0: 0n, principalOwed1: 0n, managed: true })

/** decide.test.ts's account with two managed positions on one pool, both with fees above cost. Nothing moves between reviews. */
function quiet(): Observation {
  const e = entry(POOL, baseRegistry)
  return {
    chainId: 31337,
    block: { number: 100n, hash: `0x${'11'.repeat(32)}`, timestamp: 1_000n },
    safeBlock: { number: 98n, hash: `0x${'22'.repeat(32)}` },
    account: { address: '0x00000000000000000000000000000000000000aa', deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: [7n, 8n].map((t) => ({ grant: `manage:${t}`, permissionId: `0x${'03'.repeat(32)}` as const, tokenId: t, validUntil: 10_000, active: true })),
    native: 10n ** 17n,
    balances: { USDC: 0n, cbBTC: 0n, WETH: 0n },
    positions: [position(7n, 5_000_000n), position(8n, 4_000_000n)],
    pools: [{ name: POOL, address: e.address, token0: 'USDC', token1: 'cbBTC', fee: 500, tickSpacing: 10, sqrtPriceX96: sqrtRatioAtTick(TICK), tick: TICK, liquidity: 10n ** 18n, twapTick: TICK, identity: { factoryPool: e.address, token0: address('USDC', baseRegistry), token1: address('cbBTC', baseRegistry), fee: 500, tickSpacing: 10 } }],
    ethPrice: { pool: 'pool:WETH/USDC/3000', sqrtPriceX96: sqrtRatioAtTick(-197_000), token0: 'WETH' },
    gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
    deposits: [],
    intents: { paused: false, exitRequested: false },
    slot: null,
  }
}

type Inner = { decideAndRun(o: Observation): Promise<ReviewResult> }

describe('a refused harvest on a quiet pool (otto/mamoru#569, merge gate round 7)', () => {
  test('the repeats of its premise count; on the third it is stuck and the other position is harvested', async () => {
    const journal = new MemoryJournal()
    const ran: bigint[] = []
    const e = Object.assign(Object.create(Engine.prototype) as object, {
      cfg: { mode: 'live', policy: conservadorLabV1, decideOnly: false },
      journal,
      hooks: {},
      backoff: [],
      simDiscards: new Map(),
      stuckKeys: new Map(),
      rearmed: new Set(),
      recoveredKeys: [],
      released: [],
      shadowSig: '',
      depositsAfter: 0n,
      reportBridgeFailures: () => {},
      // The simulation refuses every harvest of position 7 (the 5a7e0026 mismatch); any other op is left to run.
      runOp: async (op: OpRecord) => {
        const id = (op.intent as { tokenId?: bigint }).tokenId!
        ran.push(id)
        if (id === 7n) journal.move(op.opId, 'discarded', 'EHG_SIM_DELTA_MISMATCH', {}, 'USDC moved 1004274, the pool paid 1004276')
        else journal.move(op.opId, 'discarded', 'GAS_PRICE_OVER_CAP')
      },
    }) as unknown as Inner & Pick<Engine, 'stuck'>

    const first = await e.decideAndRun(quiet())
    expect(first.kind === 'decided' && (first.record.decision.proposal as { tokenId: bigint }).tokenId).toBe(7n)
    // Same premise, no new simulation: held as a repeat, counted (2 of 3).
    const second = await e.decideAndRun(quiet())
    expect(second.kind === 'decided' && second.record.code).toBe('REVIEW_DEDUPED')
    expect(e.stuck()).toEqual([])
    // Third: position 7 is stuck now, and this same review plans and runs position 8.
    const third = await e.decideAndRun(quiet())
    expect(e.stuck()).toEqual([expect.objectContaining({ key: `harvest|${POOL}|7`, code: 'EHG_SIM_DELTA_MISMATCH', count: SIM_DISCARD_STUCK_AFTER })])
    expect(third.kind === 'decided' && (third.record.decision.proposal as { tokenId: bigint }).tokenId).toBe(8n)
    expect(ran).toEqual([7n, 8n])
  })
})
