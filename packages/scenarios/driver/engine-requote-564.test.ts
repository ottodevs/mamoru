// otto/mamoru#564: a mint or increase refused at validation because the price moved past its minimums is freed and
// quoted again by a new op at the next review (at most PROVIDE_REQUOTES in a row), never re-sent with the same bytes.
// `bundlerRejected` is private: reached with a cast, like engine-unsigned-throw.test.ts.
import { describe, expect, test } from 'bun:test'
import type { Decision } from '@mamoru/decide'
import { baseRegistry } from '@mamoru/registry'
import { quoteMint, sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { ACTION_POLICY_REFUSED, Engine, PROVIDE_MINIMUMS_REFUSED, PROVIDE_REQUOTES, VALIDATION_REFUSAL_UNCLASSIFIED } from './engine.ts'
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

const LATEST = 66519345n
const NONCE_KEY = 7n
const NONCE = 108n

/** `spot`: one tick for every block, or the tick at a block, or a read that throws. */
function setup(spot: number | ((block: bigint) => number)) {
  const journal = new MemoryJournal()
  const settled: string[] = []
  const tickAt = typeof spot === 'number' ? () => spot : spot
  const client = {
    getBlockNumber: async () => LATEST,
    readContract: async ({ blockNumber }: { blockNumber: bigint }) => {
      const t = tickAt(blockNumber)
      return [sqrtRatioAtTick(t), t]
    },
  }
  const engine = Object.assign(Object.create(Engine.prototype) as Engine, {
    journal,
    client,
    registry: baseRegistry,
    cfg: { mode: 'live', policy: { actionPolicy: { address: V3 } } },
    nonceKey: NONCE_KEY,
    released: [] as OpRecord[],
    requotes: new Map<string, number>(),
    settlePending: async (o: OpRecord) => void settled.push(o.opId),
  })
  /** One review's op, taken to `signed` and refused by the bundler with `message`. */
  const review = async (message: string) => {
    const d = decision()
    const op = journal.propose(journal.recordDecision(d), 'positions')
    journal.move(op.opId, 'prepared', 'EHG_OK')
    journal.move(op.opId, 'simulated', 'EHG_OK', { nonceKey: NONCE_KEY, nonce: NONCE, expiresAt: prepared.expiresAt })
    journal.move(op.opId, 'signed', 'OP_SIGNED', { userOpHash: `0x${op.opId.replace('op-', '').padStart(64, '0')}` })
    await (engine as unknown as { bundlerRejected: (o: OpRecord, p: unknown, pr: unknown, m: string) => Promise<void> }).bundlerRejected(op, proposal, prepared, message)
    return journal.op(op.opId)
  }
  const released = () => (engine as unknown as { released: OpRecord[] }).released
  const replacement = (nonce: bigint, now = 1_000n, key = NONCE_KEY) => {
    Object.assign(engine, { nonceKey: key })
    return (engine as unknown as { replacementRefusal: (n: bigint, t: bigint) => string | null }).replacementRefusal(nonce, now)
  }
  return { journal, settled, review, released, replacement }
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

describe('review of #556: a refusal is freed only when confirmed, never held when unclassified', () => {
  test('a spot read that fails: VALIDATION_REFUSAL_UNCLASSIFIED, not freed, settled as before (no hold, no re-quote)', async () => {
    const { journal, settled, review, released } = setup(() => {
      throw new Error('429 compute units exceeded')
    })
    const op = await review(refusedBy(V3))
    expect(op.state).toBe('pending_reconciliation')
    expect(settled).toEqual([op.opId])
    expect(released()).toEqual([])
    const detail = journal.transitions.find((t) => t.code === 'BUNDLER_REJECTED')!.detail!
    expect(detail).toStartWith(`${VALIDATION_REFUSAL_UNCLASSIFIED} refused by ${V3}; spot not read`)
    // The operator's spend hold reads this tag as no limit (window-hold.ts, tested in bundler-reason.test.ts).
    expect(detail).toContain('PolicyViolation(')
  })

  test('minimums refused during validation but met again at the latest block: tagged, not freed, settled as before', async () => {
    const { journal, settled, review, released } = setup((b) => (b === LATEST ? -60979 : -60982))
    const op = await review(refusedBy(V3))
    expect(op.state).toBe('pending_reconciliation')
    expect(settled).toEqual([op.opId])
    expect(released()).toEqual([])
    expect(journal.transitions.find((t) => t.code === 'BUNDLER_REJECTED')?.detail).toContain('the latest block takes them again')
  })
})

describe('review of #556: the op signed after a re-quote reuses the freed op\'s nonce', () => {
  test('the same key and nonce: signed, and the pin is settled', async () => {
    const { review, released, replacement } = setup(-60982)
    const freed = await review(refusedBy(V3))
    expect(freed.requotePending).toBe(true)
    expect(replacement(NONCE)).toBeNull()
    expect(released()[0]!.requotePending).toBe(false)
    // Settled: a later op on another nonce is not held by it.
    expect(replacement(NONCE + 1n)).toBeNull()
  })

  test('the nonce moved (the freed op or another took it): the op about to be signed is dropped, the pin settled', async () => {
    const { review, released, replacement } = setup(-60982)
    await review(refusedBy(V3))
    expect(replacement(NONCE + 1n)).toContain(`nonce ${NONCE}; the account is at ${NONCE + 1n}`)
    expect(released()[0]!.requotePending).toBe(false)
  })

  test('another nonce key: dropped while the freed op can still execute; past its expiry the pin is settled', async () => {
    const { review, released, replacement } = setup(-60982)
    await review(refusedBy(V3))
    expect(replacement(0n, 1_000n, NONCE_KEY + 1n)).toContain(`nonce key ${NONCE_KEY}`)
    expect(replacement(0n, 1_000n, NONCE_KEY + 1n)).toContain(`nonce key ${NONCE_KEY}`)
    expect(released()[0]!.requotePending).toBe(true)
    expect(replacement(0n, prepared.expiresAt + 1n, NONCE_KEY + 1n)).toBeNull()
    expect(released()[0]!.requotePending).toBe(false)
  })

  test('a pin carried from an earlier engine (requotePending on a carried op) binds the next op too', () => {
    const { released, replacement } = setup(-60982)
    released().push({ opId: 'op-9', nonce: NONCE, nonceKey: NONCE_KEY, expiresAt: prepared.expiresAt, requotePending: true } as OpRecord)
    expect(replacement(NONCE + 3n)).toContain('op-9 was freed for a re-quote')
  })
})
