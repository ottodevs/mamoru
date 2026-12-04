// otto/mamoru#502: the event-driven review. With no chain-tail event of the Safe and every tick in band, a period ends on
// the shared slot0 read alone; a tail event, a tick out of band (or across a position's edge), an open operation, a tail
// that does not watch the Safe, a failed light read or an hour since the last full review run the full review, whose
// own observation comes before anything it does.
import { describe, expect, test } from 'bun:test'
import type { Observation } from '@mamoru/decide'
import { matches, type TailEvent } from '../src/chain-tail.ts'
import { FundingTailWatch, TRANSFER_TOPIC, WATCHED_SAFE_IDLE_MS, type TailWatch } from '../src/funding-tail.ts'
import type { RpcLog, Selection } from '../src/hypersync.ts'
import { fullViewOf } from '../src/operator.ts'
import { REVIEW_BAND_TICKS, REVIEW_FULL_MAX_MS, ReviewGate, SharedSlot0, type FullView } from '../src/review-gate.ts'

const SAFE = '0x00000000000000000000000000000000000000aa'
const POOL_A = '0x000000000000000000000000000000000000a001'
const POOL_B = '0x000000000000000000000000000000000000b002'
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`
const hex = (n: bigint) => `0x${n.toString(16)}`
const log = (n: bigint, addr: string, topics: string[]): RpcLog => ({ address: addr, topics, data: '0x', blockNumber: hex(n), blockHash: `0x${n.toString(16).padStart(64, '0')}`, transactionHash: `0x${n.toString(16).padStart(64, '0')}`, transactionIndex: '0x0', logIndex: '0x0', removed: false })

function fakeTail() {
  const fns: ((e: TailEvent) => void)[] = []
  const t = {
    on: true,
    cursor: 2_000n as bigint | null,
    learned: [] as { sel: Selection; from: bigint }[],
    told: [] as RpcLog[],
    asked: 0,
    learn: (sel: Selection, from: bigint) => (t.asked++, t.learned.push({ sel, from }), true),
    watching: (_sel: Selection, from: bigint) => t.on && t.cursor !== null && from <= t.cursor,
    reached: () => t.cursor,
    // otto/mamoru#541: what the tail holds for [from, to], while it is on and has reached `to`.
    answer: (sel: Selection, from: bigint, to: bigint, _count?: boolean): RpcLog[] | 'ahead' => (t.on && t.cursor !== null && to <= t.cursor ? t.told.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to && matches(sel, l)) : 'ahead'),
    onLogs: (fn: (e: TailEvent) => void) => {
      fns.push(fn)
      return () => void fns.splice(fns.indexOf(fn), 1)
    },
    tell: (e: TailEvent) => {
      if (e.logs) t.told.push(...e.logs)
      fns.forEach((f) => f(e))
    },
  }
  return t satisfies TailWatch
}

/** A gate over a fake tail (through the real FundingTailWatch, as the operator wires it) and a scripted slot0 read. */
function setup(ticks: Record<string, number | null> = { [POOL_A]: 100, [POOL_B]: -5_000 }) {
  const clock = { t: 10_000_000 }
  const tail = fakeTail()
  const gateRef: { g: ReviewGate | null } = { g: null }
  const watch = new FundingTailWatch(tail, 8453, [USDC], (k) => gateRef.g?.moved(k), () => clock.t)
  const reads: string[][] = []
  const now = { ...ticks }
  const slot0 = new SharedSlot0(
    async (pools) => {
      reads.push([...pools])
      return new Map(pools.map((p) => [p, now[p] ?? null]))
    },
    20_000,
    () => clock.t,
  )
  const gate = new ReviewGate({ slot0, watched: (safe, block, deployed, at) => watch.covers(safe, { block, deployed, at }), onLight: (k, v) => watch.watch(k, v.safe, v.block), now: () => clock.t })
  gateRef.g = gate
  return { clock, tail, watch, gate, reads, ticks: now }
}

const view = (at: number, over: Partial<FullView> = {}): FullView => ({
  at,
  block: 1_999n,
  safe: SAFE,
  deployed: true,
  pools: [
    { address: POOL_A, tick: 100, tickSpacing: 10 },
    { address: POOL_B, tick: -5_000, tickSpacing: 10 },
  ],
  ranges: [{ address: POOL_A, tickLower: 60, tickUpper: 180 }],
  ...over,
})

/**
 * The operator's review step as it is wired (operator.ts tick): in scope, the gate first; on a full answer the engine's
 * review, which observes (its own trusted read at one block) before it decides or acts; on a light one, nothing.
 */
async function period(s: ReturnType<typeof setup>, key: string, open = false): Promise<string[]> {
  const steps: string[] = []
  const g = await s.gate.check(key, open)
  if (!g.full) return ['light']
  steps.push(`full:${g.reason}`, 'observe', 'decide', 'act')
  // The full review's own observation is what the gate keeps, and the tail is asked to watch the Safe from its block.
  s.gate.noteFull(key, view(s.clock.t))
  s.watch.watch(key, SAFE, 1_999n)
  return steps
}

describe('review gate (otto/mamoru#502)', () => {
  test('no tail event and every tick in band: light check only, one shared slot0 read for every engine', async () => {
    const s = setup()
    expect(await period(s, 'acc1')).toEqual(['full:first', 'observe', 'decide', 'act'])
    expect(await period(s, 'acc2')).toEqual(['full:first', 'observe', 'decide', 'act'])
    s.clock.t += 20_000
    s.ticks[POOL_A] = 100 + REVIEW_BAND_TICKS
    expect(await period(s, 'acc1')).toEqual(['light'])
    expect(await period(s, 'acc2')).toEqual(['light'])
    // Both engines' periods were answered by one Multicall3 of slot0 over the union of their pools.
    expect(s.reads).toEqual([[POOL_A, POOL_B]])
    expect(s.gate.stats()).toMatchObject({ light: 2, full: 2, byReason: { first: 2 } })
  })

  test('a tail log naming the Safe: full observe before any action, then light again', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.clock.t += 20_000
    s.tail.tell({ logs: [log(1_995n, USDC, [TRANSFER_TOPIC, pad('0x00000000000000000000000000000000000000cc'), pad(SAFE)])] })
    s.clock.t += 1_000
    expect(await period(s, 'acc1')).toEqual(['full:tail-event', 'observe', 'decide', 'act'])
    s.clock.t += 20_000
    expect(await period(s, 'acc1')).toEqual(['light'])
  })

  test('a reorg the tail reports: full', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.clock.t += 20_000
    s.tail.tell({ reorg: true })
    s.clock.t += 1_000
    expect((await period(s, 'acc1'))[0]).toBe('full:tail-event')
  })

  test('a tick out of band: full observe before any action', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.clock.t += 20_000
    s.ticks[POOL_B] = -5_000 - REVIEW_BAND_TICKS - 1
    expect(await period(s, 'acc1')).toEqual(['full:out-of-band', 'observe', 'decide', 'act'])
  })

  test('a tick within the band that crosses a position edge: full', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.clock.t += 20_000
    s.ticks[POOL_A] = 140
    expect(await period(s, 'acc1')).toEqual(['light'])
    // The position is [60, 180): 180 is out of it, 80 ticks from the full review's 100 but the edge was crossed.
    s.clock.t += 20_000
    s.ticks[POOL_A] = 180
    s.gate.noteFull('acc1', view(s.clock.t - 20_000, { pools: [{ address: POOL_A, tick: 150, tickSpacing: 10 }, { address: POOL_B, tick: -5_000, tickSpacing: 10 }] }))
    expect((await period(s, 'acc1'))[0]).toBe('full:out-of-band')
  })

  test('a position out of its range at the full review (its wait and cooldown run on time): every review full', async () => {
    const s = setup({ [POOL_A]: 300, [POOL_B]: -5_000 })
    await period(s, 'acc1')
    s.gate.noteFull('acc1', view(s.clock.t, { pools: [{ address: POOL_A, tick: 300, tickSpacing: 10 }, { address: POOL_B, tick: -5_000, tickSpacing: 10 }] }))
    s.clock.t += 20_000
    expect((await period(s, 'acc1'))[0]).toBe('full:out-of-range')
  })

  test('a stable pool (tick spacing 1): the band is 10 ticks, not 50', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.gate.noteFull('acc1', view(s.clock.t, { pools: [{ address: POOL_A, tick: 100, tickSpacing: 10 }, { address: POOL_B, tick: -5_000, tickSpacing: 1 }] }))
    s.clock.t += 20_000
    s.ticks[POOL_B] = -5_010
    expect(await period(s, 'acc1')).toEqual(['light'])
    s.gate.noteFull('acc1', view(s.clock.t, { pools: [{ address: POOL_A, tick: 100, tickSpacing: 10 }, { address: POOL_B, tick: -5_000, tickSpacing: 1 }] }))
    s.clock.t += 20_000
    s.ticks[POOL_B] = -5_011
    expect((await period(s, 'acc1'))[0]).toBe('full:out-of-band')
  })

  test('a range on a pool the full review did not read: full', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.gate.noteFull('acc1', view(s.clock.t, { ranges: [{ address: 'unread:X', tickLower: 0, tickUpper: 1 }] }))
    s.clock.t += 20_000
    expect((await period(s, 'acc1'))[0]).toBe('full:out-of-range')
  })

  test('a light period asks the tail to keep watching the Safe (not let go as idle)', async () => {
    const s = setup()
    await period(s, 'acc1')
    const before = s.tail.asked
    s.clock.t += WATCHED_SAFE_IDLE_MS + 20_000
    // The tail kept up with the chain meanwhile (Base: 5 blocks a second).
    s.tail.cursor = 1_999n + 2_000n
    expect(await period(s, 'acc1')).toEqual(['light'])
    expect(s.tail.asked).toBeGreaterThan(before)
  })

  test('an hour since the last full review: full', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.clock.t += REVIEW_FULL_MAX_MS - 1
    // The tail kept up with the chain over that hour (Base: 5 blocks a second).
    s.tail.cursor = 1_999n + 20_000n
    expect(await period(s, 'acc1')).toEqual(['light'])
    s.clock.t += 1
    expect((await period(s, 'acc1'))[0]).toBe('full:max-age')
  })

  test('an open operation or follow-up (the operator says so): full', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.clock.t += 20_000
    expect((await period(s, 'acc1', true))[0]).toBe('full:open')
  })

  test('a tail that does not watch the Safe (stopped, behind, never asked): full, as before', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.clock.t += 20_000
    s.tail.on = false
    expect((await period(s, 'acc1'))[0]).toBe('full:unwatched')
    // A Safe the tail was never asked to watch.
    const t = setup()
    t.gate.noteFull('acc9', view(t.clock.t))
    t.clock.t += 20_000
    expect((await t.gate.check('acc9', false))).toEqual({ full: true, reason: 'unwatched' })
  })

  test('a light read that fails, or a pool it could not read: full', async () => {
    const s = setup({ [POOL_A]: 100, [POOL_B]: null })
    await period(s, 'acc1')
    s.clock.t += 20_000
    expect((await period(s, 'acc1'))[0]).toBe('full:light-failed')
    const gate = new ReviewGate({ slot0: new SharedSlot0(async () => { throw new Error('rpc down') }, 20_000), watched: () => true })
    gate.noteFull('k', view(Date.now()))
    expect(await gate.check('k', false)).toEqual({ full: true, reason: 'light-failed' })
  })

  test('a tail event during the full review is not cleared by it', async () => {
    const s = setup()
    await period(s, 'acc1')
    s.clock.t += 20_000
    const started = s.clock.t
    s.clock.t += 5_000
    s.gate.moved('acc1')
    s.gate.noteFull('acc1', view(started))
    expect((await s.gate.check('acc1', false))).toEqual({ full: true, reason: 'tail-event' })
  })

  test('fullViewOf: pools and the ranges of positions with liquidity, addresses lowercase; a range on an unread pool', () => {
    const obs = {
      block: { number: 7n, hash: '0x01', timestamp: 0n },
      account: { address: '0x00000000000000000000000000000000000000AA', deployed: true, nonceKey: 0n, nonce: 0n },
      pools: [{ name: 'WETH_USDC_500', address: '0x000000000000000000000000000000000000A001', tick: 12, tickSpacing: 10 }],
      positions: [
        { pool: 'WETH_USDC_500', tickLower: -10, tickUpper: 30, liquidity: 5n },
        { pool: 'WETH_USDC_500', tickLower: 100, tickUpper: 200, liquidity: 0n },
        { pool: null, tickLower: 0, tickUpper: 1, liquidity: 9n },
        { pool: 'CBBTC_USDC_500', tickLower: 0, tickUpper: 1, liquidity: 9n },
      ],
    } as unknown as Observation
    expect(fullViewOf(obs, 42)).toEqual({ at: 42, block: 7n, safe: SAFE, deployed: true, pools: [{ address: POOL_A, tick: 12, tickSpacing: 10 }], ranges: [{ address: POOL_A, tickLower: -10, tickUpper: 30 }, { address: 'unread:CBBTC_USDC_500', tickLower: 0, tickUpper: 1 }] })
  })
})
