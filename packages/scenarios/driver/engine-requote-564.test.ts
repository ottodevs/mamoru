// otto/mamoru#564: a mint or increase refused at validation because the price moved past its minimums is freed and
// quoted again by a new op at the next review (at most PROVIDE_REQUOTES in a row), never re-sent with the same bytes.
// `bundlerRejected` is private: reached with a cast, like engine-unsigned-throw.test.ts.
import { describe, expect, test } from 'bun:test'
import type { Decision } from '@mamoru/decide'
import { baseRegistry } from '@mamoru/registry'
import { quoteMint, sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { ACTION_POLICY_REFUSED, Engine, isRiskReducing, PROVIDE_MINIMUMS_REFUSED, PROVIDE_REQUOTES, VALIDATION_REFUSAL_UNCLASSIFIED } from './engine.ts'
import { MemoryJournal, type OpRecord } from './journal.ts'

const pin = (opId: string, key: bigint, expiresAt: bigint, seq = 108n): OpRecord => ({ opId, nonceKey: key, nonce: (key << 64n) | seq, expiresAt, requotePending: true }) as OpRecord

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
/** The EntryPoint's full nonce: key << 64 | sequence, as getNonce returns it and the engine journals it. */
const NONCE = (NONCE_KEY << 64n) | 108n
const onKey = (key: bigint, seq = 108n) => (key << 64n) | seq

/** `spot`: one tick for every block, or the tick at a block, or a read that throws. */
function setup(spot: number | ((block: bigint) => number), slot0?: () => readonly [bigint, number]) {
  const journal = new MemoryJournal()
  const settled: string[] = []
  const tickAt = typeof spot === 'number' ? () => spot : spot
  const client = {
    getBlockNumber: async () => LATEST,
    readContract: async ({ blockNumber }: { blockNumber: bigint }) => {
      if (slot0) return slot0()
      const t = tickAt(blockNumber)
      return [sqrtRatioAtTick(t), t]
    },
  }
  const engine = Object.assign(Object.create(Engine.prototype) as Engine, {
    journal,
    client,
    registry: baseRegistry,
    cfg: { mode: 'live', policy: { actionPolicy: { address: V3 }, savingsAsset: 'USDC' } },
    nonceKey: NONCE_KEY,
    released: [] as OpRecord[],
    requotes: new Map<string, number>(),
    settlePending: async (o: OpRecord) => void settled.push(o.opId),
  })
  /** One review's op, taken to `signed` and refused by the bundler with `message`. */
  const review = async (message: string, signedWith: Partial<OpRecord> = { nonceKey: NONCE_KEY, nonce: NONCE, expiresAt: prepared.expiresAt }) => {
    const d = decision()
    const op = journal.propose(journal.recordDecision(d), 'positions')
    journal.move(op.opId, 'prepared', 'EHG_OK')
    journal.move(op.opId, 'simulated', 'EHG_OK', signedWith)
    journal.move(op.opId, 'signed', 'OP_SIGNED', { userOpHash: `0x${op.opId.replace('op-', '').padStart(64, '0')}` })
    await (engine as unknown as { bundlerRejected: (o: OpRecord, p: unknown, pr: unknown, m: string) => Promise<void> }).bundlerRejected(op, proposal, prepared, message)
    return journal.op(op.opId)
  }
  const released = () => (engine as unknown as { released: OpRecord[] }).released
  const replacement = (nonce: bigint, now = 1_000n, key = NONCE_KEY, p: unknown = proposal) => {
    Object.assign(engine, { nonceKey: key })
    return (engine as unknown as { replacementRefusal: (n: bigint, t: bigint, p: unknown) => string | null }).replacementRefusal(nonce, now, p)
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
    expect(replacement(onKey(NONCE_KEY + 1n), 1_000n, NONCE_KEY + 1n)).toContain(`nonce key ${NONCE_KEY}`)
    expect(replacement(onKey(NONCE_KEY + 1n), 1_000n, NONCE_KEY + 1n)).toContain(`nonce key ${NONCE_KEY}`)
    expect(released()[0]!.requotePending).toBe(true)
    expect(replacement(onKey(NONCE_KEY + 1n), prepared.expiresAt + 1n, NONCE_KEY + 1n)).toBeNull()
    expect(released()[0]!.requotePending).toBe(false)
  })

  test('a pin carried from an earlier engine (requotePending on a carried op) binds the next op too', () => {
    const { released, replacement } = setup(-60982)
    released().push({ opId: 'op-9', nonce: NONCE, nonceKey: NONCE_KEY, expiresAt: prepared.expiresAt, requotePending: true } as OpRecord)
    expect(replacement(NONCE + 3n)).toContain('op-9 was freed for a re-quote')
  })
})

describe('review of #556 round 2: every pin binds, every settlement is kept', () => {
  test('two pins, the first expired: it is settled and the second, live on another key, still refuses', () => {
    const { released, replacement } = setup(-60982)
    released().push(pin('op-a', NONCE_KEY + 1n, 500n), pin('op-b', NONCE_KEY + 2n, 5_000n))
    expect(replacement(NONCE, 1_000n)).toContain('op-b was freed for a re-quote on nonce key')
    expect(released().map((o) => o.requotePending)).toEqual([false, true])
  })

  test('a replacement on the nonce of one pin is refused while another pin is live, and settles nothing it did not replace', () => {
    const { released, replacement } = setup(-60982)
    released().push(pin('op-a', NONCE_KEY, 5_000n), pin('op-b', NONCE_KEY + 1n, 5_000n))
    expect(replacement(NONCE, 1_000n)).toContain('op-b')
    expect(released().map((o) => o.requotePending)).toEqual([true, true])
    expect(replacement(NONCE, 6_000n)).toBeNull()
    expect(released().map((o) => o.requotePending)).toEqual([false, false])
  })

  test('a settled pin stays settled across a restart (the carried op as the operator saves and loads it)', async () => {
    const first = setup(-60982)
    await first.review(refusedBy(V3))
    expect(first.replacement(NONCE)).toBeNull()
    // The restart: the carried op through the state file's JSON (bigints kept), into a new engine.
    const carried = JSON.parse(JSON.stringify(first.released(), (_k, v) => (typeof v === 'bigint' ? { $big: v.toString() } : v)), (_k, v) => (v && typeof v === 'object' && typeof v.$big === 'string' ? BigInt(v.$big) : v)) as OpRecord[]
    const second = setup(-60982)
    second.released().push(...carried)
    expect(second.released()[0]!.requotePending).toBe(false)
    expect(second.replacement(onKey(NONCE_KEY, 200n))).toBeNull()
  })

  test("a nonce not on the engine's key is refused (the full EntryPoint nonce, never a bare sequence)", () => {
    const { released, replacement } = setup(-60982)
    expect(replacement(108n)).toContain("is not on this engine's key")
    released().push(pin('op-a', NONCE_KEY, 5_000n))
    expect(replacement(onKey(NONCE_KEY))).toBeNull()
  })

  test('an op without an on-chain expiry is never freed for a re-quote (it would pin other keys for ever)', async () => {
    const { settled, review, released } = setup(-60982)
    const op = await review(refusedBy(V3), { nonceKey: NONCE_KEY, nonce: NONCE })
    expect(op.expiresAt).toBeUndefined()
    expect(op.state).toBe('pending_reconciliation')
    expect(settled).toEqual([op.opId])
    expect(released()).toEqual([])
  })

  test('a malformed slot0 answer (the arithmetic on it throws) leaves the refusal unclassified, not untagged', async () => {
    const { journal, settled, review, released } = setup(0, () => undefined as never)
    const op = await review(refusedBy(V3))
    expect(op.state).toBe('pending_reconciliation')
    expect(settled).toEqual([op.opId])
    expect(released()).toEqual([])
    expect(journal.transitions.find((t) => t.code === 'BUNDLER_REJECTED')?.detail).toStartWith(`${VALIDATION_REFUSAL_UNCLASSIFIED} refused by ${V3}; spot not read`)
  })
})

describe('review of #556 round 3: an exit is never held behind a pin on another key', () => {
  const reduce = { kind: 'reduce', grant: 'manage-any', pool: 'pool:USDC/cbBTC/500', tokenId: 6792366n, liquidity: 10n }
  const rerange = { kind: 'rerange', grant: 'manage-any', pool: 'pool:USDC/cbBTC/500', tokenId: 6792366n, liquidity: 10n }
  const sell = { kind: 'enter_swap', grant: 'convert-any', pool: 'pool:USDC/cbBTC/500', tokenIn: 'cbBTC', tokenOut: 'USDC', fee: 500, amountIn: 1n }
  const buy = { ...sell, grant: 'enter-swap', tokenIn: 'USDC', tokenOut: 'cbBTC' }
  const mint = { kind: 'enter_mint', grant: 'manage-any', pool: 'pool:USDC/cbBTC/500', tickLower: -61320, tickUpper: -59310, amount0Desired: 1n, amount1Desired: 1n }

  test('which kinds take risk off', () => {
    for (const p of [reduce, rerange, sell]) expect(isRiskReducing(p as never, 'USDC')).toBe(true)
    for (const p of [buy, mint, proposal, { kind: 'harvest' }, { kind: 'vault_deposit' }, { kind: 'vault_redeem' }, { kind: 'bridge_out' }]) expect(isRiskReducing(p as never, 'USDC')).toBe(false)
  })

  test('a live pin on another key: an exit is signed and the pin stays; a provide is still refused', () => {
    const { released, replacement } = setup(-60982)
    released().push(pin('op-a', NONCE_KEY + 1n, 5_000n))
    for (const exit of [reduce, rerange, sell]) {
      expect(replacement(NONCE, 1_000n, NONCE_KEY, exit)).toBeNull()
      expect(released()[0]!.requotePending).toBe(true)
    }
    for (const provide of [proposal, mint, buy]) expect(replacement(NONCE, 1_000n, NONCE_KEY, provide)).toContain('op-a was freed for a re-quote on nonce key')
    expect(released()[0]!.requotePending).toBe(true)
  })

  test("an exit still gets the nonce-key guard and a moved nonce's refusal", () => {
    const { released, replacement } = setup(-60982)
    expect(replacement(108n, 1_000n, NONCE_KEY, reduce)).toContain("is not on this engine's key")
    released().push(pin('op-a', NONCE_KEY, 5_000n))
    expect(replacement(NONCE + 1n, 1_000n, NONCE_KEY, reduce)).toContain('the account is at')
  })
})
