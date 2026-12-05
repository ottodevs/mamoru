// otto/mamoru#564: a mint or increase refused at validation because the price moved past its minimums is freed and
// quoted again by a new op at the next review (at most PROVIDE_REQUOTES in a row), never re-sent with the same bytes.
// `bundlerRejected` is private: reached with a cast, like engine-unsigned-throw.test.ts.
import { describe, expect, test } from 'bun:test'
import type { Decision } from '@mamoru/decide'
import { baseRegistry } from '@mamoru/registry'
import { quoteMint, sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { ACTION_POLICY_REFUSED, Engine, PROVIDE_MINIMUMS_REFUSED, PROVIDE_REQUOTES } from './engine.ts'
import { MemoryJournal, type OpRecord } from './journal.ts'

const V3 = '0xDD2E387B748420C6501EC96Ec48F87cDEdf16749'
const OTHER_POLICY = '0x1111111111111111111111111111111111111111'
const PERMISSION_ID = `0x${'ab'.repeat(32)}`
const refusedBy = (policy: string) => `AA23 reverted: PolicyViolation(${PERMISSION_ID}, ${policy})`

const proposal = {
  kind: 'increase_liquidity',
  grant: 'positions',
  bucket: 'growth',
  pool: 'pool:USDC/cbBTC/500',
  tokenId: 6792366n,
  tickLower: -61320,
  tickUpper: -59310,
  amount0Desired: 36_600_000n,
  amount1Desired: 18_832n,
} as const
// The refused op's minimums: at-spot, 50 bps, at the decision tick -60979 (what the engine signed before the fix).
const atSpot = quoteMint({ sqrtPriceX96: sqrtRatioAtTick(-60979), tickLower: proposal.tickLower, tickUpper: proposal.tickUpper, amount0Desired: proposal.amount0Desired, amount1Desired: proposal.amount1Desired, slippageBps: 50 })
const prepared = { calls: [], expiresAt: 2_000_000_000n, provide: { amount0Min: atSpot.amount0Min, amount1Min: atSpot.amount1Min } }

let seq = 0
const decision = () => ({ decisionId: `0xd${++seq}`, premiseHash: '0x01', reason: 'DECIDE_ENTER', proposal, observationRef: { block: 1n, hash: '0x02' }, policyRef: { version: 'v' } }) as unknown as Decision

function setup(spotTick: number) {
  const journal = new MemoryJournal()
  const settled: string[] = []
  const client = {
    getBlockNumber: async () => 66519345n,
    readContract: async () => [sqrtRatioAtTick(spotTick), spotTick],
  }
  const engine = Object.assign(Object.create(Engine.prototype) as Engine, {
    journal,
    client,
    registry: baseRegistry,
    cfg: { mode: 'live', policy: { actionPolicy: { address: V3 } } },
    released: [] as OpRecord[],
    requotes: new Map<string, number>(),
    settlePending: async (o: OpRecord) => void settled.push(o.opId),
  })
  /** One review's op, taken to `signed` and refused by the bundler with `message`. */
  const review = async (message: string) => {
    const d = decision()
    const op = journal.propose(journal.recordDecision(d), 'positions')
    journal.move(op.opId, 'prepared', 'EHG_OK')
    journal.move(op.opId, 'simulated', 'EHG_OK')
    journal.move(op.opId, 'signed', 'OP_SIGNED', { userOpHash: `0x${op.opId.replace('op-', '').padStart(64, '0')}` })
    await (engine as unknown as { bundlerRejected: (o: OpRecord, p: unknown, pr: unknown, m: string) => Promise<void> }).bundlerRejected(op, proposal, prepared, message)
    return journal.op(op.opId)
  }
  const released = () => (engine as unknown as { released: OpRecord[] }).released
  return { journal, settled, review, released }
}

describe('a minimum refusal is quoted again by a new op, bounded (otto/mamoru#564)', () => {
  test(`3 ticks lower: freed and re-quoted ${PROVIDE_REQUOTES} times, each by a new op; the next refusal is settled as before`, async () => {
    const { journal, settled, review, released } = setup(-60982)
    const ops: OpRecord[] = []
    for (let i = 1; i <= PROVIDE_REQUOTES; i++) {
      const op = await review(refusedBy(V3))
      ops.push(op)
      expect(op.state).toBe('failed')
      expect(op.stateCode).toBe('RECON_UNINCLUDABLE')
      // The slot is free: the next review proposes (and signs) a new op.
      expect(journal.live).toBeNull()
      expect(released().map((o) => o.opId)).toContain(op.opId)
      const rejected = journal.transitions.find((t) => t.opId === op.opId && t.code === 'BUNDLER_REJECTED')!
      expect(rejected.detail).toStartWith(`${PROVIDE_MINIMUMS_REFUSED} block `)
      expect(rejected.detail).toContain('tick -60982')
      expect(journal.transitions.at(-1)?.detail).toContain(`(${i} of ${PROVIDE_REQUOTES})`)
    }
    expect(new Set(ops.map((o) => o.opId)).size).toBe(PROVIDE_REQUOTES)
    expect(new Set(ops.map((o) => o.userOpHash)).size).toBe(PROVIDE_REQUOTES)
    expect(settled).toEqual([])

    // Past the bound: no new op, the refused one holds the slot until the chain settles it (expiry, then backoff).
    const last = await review(refusedBy(V3))
    expect(last.state).toBe('pending_reconciliation')
    expect(last.stateCode).toBe('BUNDLER_REJECTED')
    expect(journal.live?.opId).toBe(last.opId)
    expect(settled).toEqual([last.opId])
    expect(released().map((o) => o.opId)).not.toContain(last.opId)
  })

  test('the spot back inside the minimums: not a minimum refusal, settled as before, tagged as the policy refusal', async () => {
    const { journal, settled, review } = setup(-60979)
    const op = await review(refusedBy(V3))
    expect(op.state).toBe('pending_reconciliation')
    expect(settled).toEqual([op.opId])
    expect(journal.transitions.find((t) => t.code === 'BUNDLER_REJECTED')?.detail).toStartWith(`${ACTION_POLICY_REFUSED} refused by ${V3}`)
  })

  test("a PolicyViolation by another policy, or a reason without one, is left untagged and settled as before", async () => {
    for (const message of [refusedBy(OTHER_POLICY), 'AA23 reverted']) {
      const { journal, settled, review } = setup(-60982)
      const op = await review(message)
      expect(op.state).toBe('pending_reconciliation')
      expect(settled).toEqual([op.opId])
      expect(journal.transitions.find((t) => t.code === 'BUNDLER_REJECTED')?.detail).toBe(message)
    }
  })
})
