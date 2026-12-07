// otto/mamoru#569, spec 016 PR A: the engine tells its backoff registry how each op of a candidate key ended (OBK-O1),
// once, from the journal; ops without a key (an older process) are not counted. Private methods reached with a cast.
import { describe, expect, test } from 'bun:test'
import { candidateKey, type Decision, type Observation, type Proposal } from '@mamoru/decide'
import { Engine } from './engine.ts'
import { MemoryJournal } from './journal.ts'
import { BackoffRegistry } from './op-backoff.ts'

const POOL = 'pool:USDC/cbBTC/500'
const harvest = { kind: 'harvest', grant: 'manage-any', pool: POOL, tokenId: 7n, fees0: 1_000n, fees1: 0n, convert: null } as unknown as Proposal
const KEY = candidateKey(harvest, 'harvest')
const obs = (ts: bigint, liquidity = 5n) => ({ positions: [{ tokenId: 7n, pool: POOL, tickLower: -10, tickUpper: 10, liquidity }], sessions: [], block: { number: 1n, timestamp: ts } }) as unknown as Observation

function setup() {
  const journal = new MemoryJournal()
  const engine = Object.assign(Object.create(Engine.prototype) as object, { journal, cfg: { account: '0x00', policy: { policyId: 'p' } }, backoffReg: new BackoffRegistry(), discardsCounted: new Set(), discardsNoted: 0 }) as unknown as Engine
  const note = (o: Observation) => (engine as unknown as { noteBackoff: (o: Observation) => void }).noteBackoff(o)
  let n = 0
  const op = (keyed: boolean, end: 'discarded' | 'confirmed', code = 'EHG_SIM_DELTA_MISMATCH') => {
    const d = { decisionId: `0x${(++n).toString(16)}`, premiseHash: '0x01', reason: 'DECIDE_HARVEST', proposal: harvest, observationRef: { block: 1n, hash: '0x02' }, policyRef: { version: 'v' }, ...(keyed ? { candidateKey: KEY, origin: 'harvest' } : {}) } as unknown as Decision
    const o = journal.propose(journal.recordDecision(d), 'manage-any')
    if (end === 'discarded') journal.move(o.opId, 'discarded', code as never, {}, 'USDC moved 1, the Collect paid 2')
    else for (const [s, c] of [['prepared', 'EHG_OK'], ['simulated', 'EHG_OK'], ['signed', 'OP_SIGNED'], ['submitted', 'BUNDLER_ACCEPTED'], ['included', 'OP_INCLUDED'], ['confirmed', 'EXEC_OK']] as const) journal.move(o.opId, s, c as never)
  }
  return { engine, note, op }
}

describe('engine backoff bookkeeping (spec 016 PR A)', () => {
  test('three discards of a keyed harvest page once; notes of the same ops are not counted again; success resolves', () => {
    const { engine, note, op } = setup()
    for (let i = 0; i < 3; i++) {
      op(true, 'discarded')
      note(obs(1_000n + BigInt(i) * 900n))
      note(obs(1_000n + BigInt(i) * 900n + 1n))
    }
    expect(engine.backoffEntries()).toMatchObject([{ key: KEY, cls: 'routine', count: 3, code: 'EHG_SIM_DELTA_MISMATCH', paged: true }])
    expect(engine.takeBackoffEvents().map((e) => e.type)).toEqual(['page'])
    op(true, 'confirmed')
    note(obs(5_000n))
    expect(engine.backoffEntries()).toEqual([])
    expect(engine.takeBackoffEvents().map((e) => e.type)).toEqual(['recovered'])
  })

  test('an op without a key (opened by an older process) and a provider fault are never counted', () => {
    const { engine, note, op } = setup()
    op(false, 'discarded')
    op(true, 'discarded', 'OBS_RPC_UNAVAILABLE')
    note(obs(1_000n))
    expect(engine.backoffEntries()).toEqual([])
  })

  test('#564: a mint freed for a re-quote is not counted (the re-quote is its next try)', () => {
    const { engine, note, op } = setup()
    op(true, 'discarded')
    const j = (engine as unknown as { journal: import('./journal.ts').MemoryJournal }).journal
    const o = j.ops.at(-1)!
    Object.assign(o, { state: 'failed', stateCode: 'RECON_UNINCLUDABLE', requotePending: true })
    note(obs(1_000n))
    expect(engine.backoffEntries()).toEqual([])
  })
})
