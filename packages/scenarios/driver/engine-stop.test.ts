// otto/mamoru#553 (spec 023 SP-07): when the engine asks where the automatic stop stands, and what it decides without an
// answer. The engine is built from the prototype, like engine-decide-only.test.ts, and decides only.
import { describe, expect, spyOn, test } from 'bun:test'
import { canonicalJson, decide, type Observation } from '@mamoru/decide'
import { conservadorLiveV2, DEFAULT_ENGINE_SETTINGS, grantKey, type PolicyVersion, withEngineSettings } from '@mamoru/policy'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { Engine, type EngineConfig, type ReviewResult } from './engine.ts'
import { MemoryJournal } from './journal.ts'

const OFF = withEngineSettings(conservadorLiveV2, DEFAULT_ENGINE_SETTINGS)
const ON = withEngineSettings(conservadorLiveV2, { ...DEFAULT_ENGINE_SETTINGS, stop: { floorBps: 8500, multiplier: 2, reentry: 'hand' } }, { stopNamed: true })
const pool = (name: string, tick: number) => {
  const e = entry(name, baseRegistry)
  return { name, address: e.address, token0: e.token0!, token1: e.token1!, fee: e.fee!, tickSpacing: e.tickSpacing!, sqrtPriceX96: sqrtRatioAtTick(tick), tick, liquidity: 10n ** 22n, twapTick: tick, twapLiquidity: 10n ** 22n, identity: { factoryPool: e.address, token0: address(e.token0!, baseRegistry), token1: address(e.token1!, baseRegistry), fee: e.fee!, tickSpacing: e.tickSpacing! } }
}

/** 1,000 USDC on the Safe and nothing placed yet. */
const seen = () =>
  ({
    chainId: 8453, block: { number: 100n, hash: `0x${'11'.repeat(32)}`, timestamp: 1_000n }, safeBlock: { number: 98n, hash: `0x${'22'.repeat(32)}` },
    account: { address: '0x00000000000000000000000000000000000000aa', deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: conservadorLiveV2.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}`, validUntil: 10_000, active: true })),
    native: 10n ** 17n, balances: { USDC: 1_000_000_000n, USDT: 0n, cbBTC: 0n, WETH: 0n }, positions: [], pools: [pool('pool:USDC/USDT/100', 1), pool('pool:USDC/cbBTC/500', -69_080), pool('pool:WETH/USDC/3000', -193_380)],
    ethPrice: { pool: 'pool:WETH/USDC/3000', sqrtPriceX96: sqrtRatioAtTick(-193_380), token0: 'WETH' }, gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n }, deposits: [], intents: { paused: false, exitRequested: false }, slot: null,
  }) as unknown as Observation

async function review(policy: PolicyVersion, stop?: EngineConfig['stop'], over: Partial<Observation> = {}) {
  const e = Object.assign(Object.create(Engine.prototype) as Engine, {
    cfg: { mode: 'live', policy, decideOnly: true, account: '0xaa', ...(stop ? { stop } : {}) }, journal: new MemoryJournal(), hooks: {}, backoff: [], released: [], shadowSig: '', depositsAfter: 0n, reranges: [], lastRerangeAt: null, pendingRetune: null,
    outOfRange: new Map(), outOfRangeReviewedAt: null, outOfRangeSavedAt: null, minObservationBlock: 0n, reportBridgeFailures: () => {}, observationFloorNow: () => 0n, observe: async () => ({ ...seen(), ...over }),
  }) as unknown as { review(): Promise<ReviewResult> }
  const r = await e.review()
  if (r.kind !== 'decided') throw new Error(r.code)
  return { obs: r.observation, d: r.record.decision }
}

describe('the stop in a review', () => {
  test('without one on the policy it is never asked for, and the record is byte for byte the one of an engine without the hook', async () => {
    let asked = 0
    const plain = await review(OFF)
    const hooked = await review(OFF, async () => (asked++, { shareBps: 0 }))
    expect(asked).toBe(0)
    expect(canonicalJson(hooked)).toBe(canonicalJson(plain))
    expect(hooked.obs.stop).toBeUndefined()
    expect(plain.d.proposal).not.toBeNull()
  })

  test('it reaches the decision, on the observation the hook was asked for', async () => {
    let given: Observation | null = null
    const at = await review(ON, async (o) => ((given = o), { shareBps: 6000 }))
    expect(at.obs).toEqual({ ...given!, stop: { shareBps: 6000 } })
    expect(at.d.targets).toContainEqual({ bucket: 'stables', preference: 7000 })
    expect((await review(ON, async () => ({ shareBps: 0, selling: true }))).d.targets).toContainEqual({ bucket: 'stables', preference: 10_000 })
  })

  const down = async () => { throw new Error('rpc down') }
  test.each([['no answer', async () => null], ['a throw', down], ['no hook at all', undefined]] as [string, EngineConfig['stop']][])('%s: nothing is proposed, also when the observation came with an older answer or a peak of the Lab', async (_name, hook) => {
    const spy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const over of [{}, { stop: { shareBps: 6000 } }, { guard: { pools: {}, peakValue: 2_000_000_000n } }] as Partial<Observation>[]) {
        const r = await review(ON, hook, over)
        expect(r.obs.stop).toBeUndefined()
        expect(r.obs.guard).toEqual(over.guard)
        expect([r.d.proposal, r.d.reason]).toEqual([null, 'RISK_STOP_UNREAD'])
        expect(r.d).toEqual(decide(r.obs, ON))
      }
      expect(spy).toHaveBeenCalledTimes(hook === down ? 3 : 0)
    } finally {
      spy.mockRestore()
    }
  })
})
