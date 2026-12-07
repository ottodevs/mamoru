// otto/mamoru#569, spec 015 part 3: a kind and pool whose simulation refuses it the same way SIM_DISCARD_STUCK_AFTER
// times in a row stops being prepared and simulated (REVIEW_STUCK) until its state changes. Since 1 Dec one harvest was
// simulated and discarded 157 times ("USDC moved 1004274, the Collect paid 1004276"): its premise holds the accrued
// fees, which grow every block, so the premise dedupe never held it. Private methods are reached with a cast.
import { describe, expect, test } from 'bun:test'
import type { Decision, Observation, Proposal } from '@mamoru/decide'
import type { ReasonCode } from '@mamoru/domain'
import { Engine, SIM_DISCARD_STUCK_AFTER, STUCK_PROBE_MAX_SECONDS, STUCK_PROBE_SECONDS, stuckFingerprint, stuckKeyOf, stuckProbeAfter, type StuckKey } from './engine.ts'
import { MemoryJournal, type OpRecord } from './journal.ts'

const POOL = 'pool:USDC/cbBTC/500'
const harvest = { kind: 'harvest', grant: 'manage-any', pool: POOL, tokenId: 6_767_647n, fees0: 1_004_276n, fees1: 0n, convert: null } as unknown as Proposal
const KEY = stuckKeyOf(harvest)
const position = { tokenId: 6_767_647n, pool: POOL, tickLower: -62_830, tickUpper: -60_820, liquidity: 117_729_662n }
const obs = (over: Partial<typeof position> = {}, ts = 1_796_000_000n) => ({ positions: [{ ...position, ...over }], block: { number: 1n, timestamp: ts } }) as unknown as Observation

type Internals = {
  noteOutcome: (op: OpRecord, o: Observation) => void
  stuckHolds: (p: Proposal, now: bigint) => boolean
  pruneStuck: (o: Observation) => void
  includedAgain: (op: OpRecord) => void
}

function setup() {
  const journal = new MemoryJournal()
  const engine: Engine = Object.assign(Object.create(Engine.prototype) as object, {
    journal,
    cfg: { policy: { policyId: 'conservador-live-v8', harvest: { minUsdc: 1_000_000n } } },
    simDiscards: new Map(),
    stuckKeys: new Map(),
    rearmed: new Set(),
    recoveredKeys: [],
  }) as unknown as Engine
  const i = engine as unknown as Internals & { rearmed: Set<string>; recoveredKeys: string[] }
  let n = 0
  /** One review's op of this harvest: discarded with `code`, or (any other `state`) sent, included and confirmed. */
  const review = (code: ReasonCode | null, o = obs(), state: OpRecord['state'] = 'discarded', proposal: Proposal = harvest) => {
    const d = { decisionId: `0x${(++n).toString(16)}`, premiseHash: `0x${n.toString(16)}`, reason: 'DECIDE_HARVEST', proposal, observationRef: { block: 1n, hash: '0x02' }, policyRef: { version: 'v' } } as unknown as Decision
    const op = journal.propose(journal.recordDecision(d), 'manage-any')
    if (state === 'discarded') journal.move(op.opId, 'discarded', code!, {}, `USDC moved ${1_004_274 + n}, the Collect paid ${1_004_276 + n}`)
    else {
      journal.move(op.opId, 'prepared', 'EHG_OK')
      journal.move(op.opId, 'simulated', 'EHG_OK')
      journal.move(op.opId, 'signed', 'OP_SIGNED')
      journal.move(op.opId, 'submitted', 'BUNDLER_ACCEPTED')
      journal.move(op.opId, 'included', 'OP_INCLUDED')
      journal.move(op.opId, 'confirmed', 'EXEC_OK')
    }
    i.noteOutcome(op, o)
    return op
  }
  /** What decideAndRun asks at the start of a review: prune on this observation, then is this proposal held. */
  const held = (o = obs(), p: Proposal = harvest) => (i.pruneStuck(o), i.stuckHolds(p, (o as unknown as { block: { timestamp: bigint } }).block.timestamp))
  return { engine, i, review, held }
}

describe('repeated identical simulation discards (otto/mamoru#569)', () => {
  test(`${SIM_DISCARD_STUCK_AFTER} identical discards in a row stick the kind and pool; the next review does not simulate it`, () => {
    const { engine, review, held } = setup()
    for (let k = 1; k < SIM_DISCARD_STUCK_AFTER; k++) {
      review('EHG_SIM_DELTA_MISMATCH')
      expect(held()).toBe(false)
    }
    review('EHG_SIM_DELTA_MISMATCH')
    expect(held()).toBe(true)
    const s = engine.stuck()
    expect(s).toHaveLength(1)
    expect(s[0]).toMatchObject({ key: KEY, code: 'EHG_SIM_DELTA_MISMATCH', count: SIM_DISCARD_STUCK_AFTER, since: 1_796_000_000n } satisfies Partial<StuckKey>)
    expect(s[0]!.detail).toContain('the Collect paid')
  })

  test('a divergence sticks at the first discard', () => {
    const { engine, review, held } = setup()
    review('EHG_COLLECT_DIVERGENCE')
    expect(held()).toBe(true)
    expect(engine.stuck()[0]).toMatchObject({ code: 'EHG_COLLECT_DIVERGENCE', count: 1 })
  })

  test('another code restarts the count; a provider fault neither counts nor restarts it', () => {
    const { review, held } = setup()
    review('EHG_SIM_DELTA_MISMATCH')
    review('EHG_SIM_REVERT')
    review('EHG_SIM_DELTA_MISMATCH')
    expect(held()).toBe(false)
    review('EHG_SIM_UNAVAILABLE')
    review('OBS_RPC_UNAVAILABLE')
    review('EHG_SIM_DELTA_MISMATCH')
    expect(held()).toBe(false)
    review('EHG_SIM_DELTA_MISMATCH')
    expect(held()).toBe(true)
  })

  test('a discard that is not a simulation verdict, or an op that reached signing, restarts the count', () => {
    const { review, held } = setup()
    review('EHG_SIM_DELTA_MISMATCH')
    review('EHG_SIM_DELTA_MISMATCH')
    review('GAS_PRICE_OVER_CAP')
    review('EHG_SIM_DELTA_MISMATCH')
    review('EHG_SIM_DELTA_MISMATCH')
    expect(held()).toBe(false)
    review(null, obs(), 'confirmed')
    review('EHG_SIM_DELTA_MISMATCH')
    review('EHG_SIM_DELTA_MISMATCH')
    expect(held()).toBe(false)
  })

  test('fees, prices and blocks do not re-arm it; a change of its positions or policy does, counted from zero', () => {
    const { engine, review, held } = setup()
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_DELTA_MISMATCH')
    expect(held(obs({}, 1_796_000_900n))).toBe(true)
    expect(held(obs({ liquidity: position.liquidity + 1n }))).toBe(false)
    expect(engine.stuck()).toEqual([])
    review('EHG_SIM_DELTA_MISMATCH')
    expect(held()).toBe(false)
  })

  test('the fingerprint is the whole policy (a retune with the same id counts) and the positions on that pool only', () => {
    const policy = { policyId: 'p1', harvest: { minUsdc: 1_000_000n } }
    const a = stuckFingerprint(obs(), policy, POOL)
    expect(stuckFingerprint(obs(), { ...policy, policyId: 'p2' }, POOL)).not.toBe(a)
    expect(stuckFingerprint(obs(), { ...policy, harvest: { minUsdc: 2_000_000n } }, POOL)).not.toBe(a)
    expect(stuckFingerprint({ positions: [...obs().positions, { ...position, tokenId: 1n, pool: 'pool:WETH/USDC/500' }] } as unknown as Observation, policy, POOL)).toBe(a)
  })

  test('a retune of the running policy re-arms a stuck key (review of #575)', () => {
    const { engine, review, held } = setup()
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_DELTA_MISMATCH')
    expect(held()).toBe(true)
    ;(engine as unknown as { cfg: { policy: unknown } }).cfg.policy = { policyId: 'conservador-live-v8', harvest: { minUsdc: 2_000_000n } }
    expect(held()).toBe(false)
  })

  test('another position of the same kind and pool is never held by a stuck one (review of #575)', () => {
    const { review, held } = setup()
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_DELTA_MISMATCH')
    expect(held()).toBe(true)
    expect(held(obs(), { ...harvest, tokenId: 1n } as Proposal)).toBe(false)
  })

  test('an exit is counted and reported stuck but never held: it keeps being tried (review of #575)', () => {
    const { engine, review, held } = setup()
    const reduce = { kind: 'reduce', grant: 'manage-any', pool: POOL, tokenId: 6_767_647n, liquidity: 1n, why: 'chain_exit' } as unknown as Proposal
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_REVERT', obs(), 'discarded', reduce)
    expect(engine.stuck()).toEqual([expect.objectContaining({ key: stuckKeyOf(reduce), holds: false })])
    expect(held(obs(), reduce)).toBe(false)
    // It keeps failing every review: one episode, its start unchanged, so the operator pages once (review of #575, round 2).
    review('EHG_SIM_REVERT', obs({}, 1_796_009_000n), 'discarded', reduce)
    review('EHG_SIM_REVERT', obs({}, 1_796_018_000n), 'discarded', reduce)
    expect(engine.stuck()).toEqual([expect.objectContaining({ count: SIM_DISCARD_STUCK_AFTER + 2, since: 1_796_000_000n })])
    // It lands: no longer stuck.
    review(null, obs(), 'confirmed', reduce)
    ;(engine as unknown as Internals).includedAgain(engine.journal.ops.at(-1)!)
    expect(engine.stuck()).toEqual([])
  })

  test('a stuck key whose position is gone (a re-range minted another) is re-armed on the next review, proposed or not (review of #575, round 2)', () => {
    const { engine, review } = setup()
    const i = engine as unknown as Internals
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_DELTA_MISMATCH')
    expect(engine.stuck()).toHaveLength(1)
    i.pruneStuck(obs())
    expect(engine.stuck()).toHaveLength(1)
    i.pruneStuck(obs({ tokenId: 6_800_000n }))
    expect(engine.stuck()).toEqual([])
  })

  test('a re-armed key whose op is included again is reported recovered once', () => {
    const { engine, i, review, held } = setup()
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_DELTA_MISMATCH')
    expect(held(obs({ liquidity: 1n }))).toBe(false)
    expect(i.rearmed.has(KEY)).toBe(true)
    expect(engine.takeRecovered()).toEqual([])
    i.includedAgain(review(null, obs({ liquidity: 1n }), 'confirmed'))
    expect(engine.takeRecovered()).toEqual([KEY])
    expect(engine.takeRecovered()).toEqual([])
    i.includedAgain(review(null, obs({ liquidity: 1n }), 'confirmed'))
    expect(engine.takeRecovered()).toEqual([])
  })

  test('review of #575 round 4: a held key is probed after STUCK_PROBE_SECONDS, doubling per failed probe, without a new episode', () => {
    const { engine, review, held } = setup()
    const T = 1_796_000_000n
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_DELTA_MISMATCH', obs({}, T))
    expect(held(obs({}, T + STUCK_PROBE_SECONDS - 1n))).toBe(true)
    // The probe is due: not held, so decide may plan it (fees may have changed what the simulation says).
    expect(held(obs({}, T + STUCK_PROBE_SECONDS))).toBe(false)
    review('EHG_SIM_DELTA_MISMATCH', obs({}, T + STUCK_PROBE_SECONDS))
    expect(engine.stuck()[0]).toMatchObject({ since: T, probes: 1, probeAt: T + STUCK_PROBE_SECONDS + 2n * STUCK_PROBE_SECONDS })
    expect(held(obs({}, T + 2n * STUCK_PROBE_SECONDS))).toBe(true)
    expect(stuckProbeAfter(0)).toBe(STUCK_PROBE_SECONDS)
    expect(stuckProbeAfter(10)).toBe(STUCK_PROBE_MAX_SECONDS)
  })

  test('review of #575 round 4: an exit that reverts 3x, then is discarded GAS_PRICE_OVER_CAP, then reverts 3x again opens a new episode', () => {
    const { engine, review } = setup()
    const reduce = { kind: 'reduce', grant: 'manage-any', pool: POOL, tokenId: 6_767_647n, liquidity: 1n, why: 'chain_exit' } as unknown as Proposal
    const T = 1_796_000_000n
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_REVERT', obs({}, T + BigInt(k)), 'discarded', reduce)
    expect(engine.stuck()).toEqual([expect.objectContaining({ since: T + 2n, count: 3 })])
    review('GAS_PRICE_OVER_CAP', obs({}, T + 900n), 'discarded', reduce)
    expect(engine.stuck()).toEqual([])
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_REVERT', obs({}, T + 1_800n + BigInt(k)), 'discarded', reduce)
    // A new `since`: the operator's tracker treats it as a new episode and pages again.
    expect(engine.stuck()).toEqual([expect.objectContaining({ since: T + 1_802n, count: 3 })])
  })

  test('a different verdict code ends the episode and starts a new streak', () => {
    const { engine, review } = setup()
    for (let k = 0; k < SIM_DISCARD_STUCK_AFTER; k++) review('EHG_SIM_DELTA_MISMATCH', obs({}, 1_796_000_000n))
    review('EHG_SIM_REVERT', obs({}, 1_796_009_000n))
    expect(engine.stuck()).toEqual([])
  })
})
