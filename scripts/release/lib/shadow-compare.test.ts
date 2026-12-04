import { describe, expect, test } from 'bun:test'
import { pairOneToOne, AFTER_LIVE_OP_MS, AFTER_LIVE_OP_MS_BY_UNIT, AGREE_MIN_PAIRS, compareShadow, followGap, parseDecisionLog, shadowErrorsIn, type DecisionRecord } from './shadow-compare.ts'

const T0 = Date.parse('2026-12-03T10:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

function rec(block: number, s: number, over: Partial<DecisionRecord> = {}): DecisionRecord {
  return { at: at(s), chainId: 8453, account: 'acc-1', block: String(block), kind: 'hold', reason: 'DECIDE_NO_CAPITAL', code: 'DECIDE_HOLD', premiseHash: '0x1', proposal: null, held: null, inputHash: `0xin${block}`, reviewMs: 20_000, ...over }
}

/** `n` holds every 20 s (Base), from second `s0`, at blocks 100 + 10 i. */
const holds = (n: number, s0 = 0, over: Partial<DecisionRecord> = {}) => Array.from({ length: n }, (_, i) => rec(100 + i * 10, s0 + i * 20, over))
/** The same reviews a few seconds later, a few blocks on: what a shadow on its own clock writes. */
const offset = (rs: DecisionRecord[], s = 7) => rs.map((r) => ({ ...r, at: new Date(Date.parse(r.at) + s * 1000).toISOString(), block: String(Number(r.block) + 3), inputHash: `${r.inputHash}-later` }))
const window = { from: T0 - 60_000, to: T0 + 4 * 3_600_000 }
const enter = { kind: 'enter', reason: 'DECIDE_ENTER', code: 'DECIDE_ENTER', proposal: 'enter_swap|pool:USDC/cbBTC/500' }

describe('pairing on the nearest review of the same account', () => {
  test('agree: reviews a few seconds and blocks apart pair, all the same', () => {
    const v = compareShadow(holds(AGREE_MIN_PAIRS), offset(holds(AGREE_MIN_PAIRS)), window)
    expect(v.pairs).toBe(AGREE_MIN_PAIRS)
    expect(v.sameBlock.pairs).toBe(0)
    expect(v.verdict).toBe('agree')
  })

  test('insufficient under the minimum of pairs', () => {
    const v = compareShadow(holds(AGREE_MIN_PAIRS - 1), offset(holds(AGREE_MIN_PAIRS - 1)), window)
    expect(v.verdict).toBe('insufficient')
    expect(v.why).toContain('29 pair(s)')
  })

  test('±30 s on Base; one review period when it is longer (Monad, 5 min)', () => {
    // Base reviews 2 min apart, the shadow 45 s after each: none within 30 s.
    const sparse = (s0: number) => holds(40).map((r, i) => ({ ...r, at: at(s0 + i * 120) }))
    expect(compareShadow(sparse(0), sparse(45), window).pairs).toBe(0)
    const monad = (s0: number) => holds(40, s0, { chainId: 143, reviewMs: 300_000 }).map((r, i) => ({ ...r, at: at(s0 + i * 300) }))
    const v = compareShadow(monad(0), monad(100), window)
    expect(v.pairs).toBe(40)
    expect(v.verdict).toBe('agree')
  })

  test('another account or chain never pairs', () => {
    expect(compareShadow(holds(40), offset(holds(40, 0, { account: 'acc-2' })), window).pairs).toBe(0)
    expect(compareShadow(holds(40), offset(holds(40, 0, { chainId: 143 })), window).pairs).toBe(0)
  })

  test('diverge under 97% the same, each differing pair listed with both lines', () => {
    const shadow = offset(holds(100)).map((r, i) => (i < 4 ? { ...r, reason: 'DECIDE_WAIT' } : r))
    const v = compareShadow(holds(100), shadow, window)
    expect(v.sameDecision).toBe(96)
    expect(v.verdict).toBe('diverge')
    expect(v.differing[0]).toMatchObject({ account: 'acc-1', chainId: 8453, live: { block: '100', reason: 'DECIDE_NO_CAPITAL' }, shadow: { block: '103', reason: 'DECIDE_WAIT' } })
    // Three in a hundred is within the bound.
    expect(compareShadow(holds(100), offset(holds(100)).map((r, i) => (i < 3 ? { ...r, reason: 'DECIDE_WAIT' } : r)), window).verdict).toBe('agree')
  })
})

describe('same input, different decision', () => {
  test('one is enough to diverge, even under the minimum of pairs', () => {
    const live = holds(5)
    const shadow = [...offset(holds(4)), { ...live[4]!, reason: 'DECIDE_WAIT' }]
    const v = compareShadow(live, shadow, window)
    expect(v.sameInputDifferentDecision).toBe(1)
    expect(v.sameInputDiffs[0]).toMatchObject({ live: { inputHash: '0xin140', reason: 'DECIDE_NO_CAPITAL' }, shadow: { reason: 'DECIDE_WAIT' } })
    expect(v.verdict).toBe('diverge')
  })

  test('the same input deciding the same is no divergence; the exact block is reported apart', () => {
    const v = compareShadow(holds(40), holds(40), window)
    expect(v.sameInputDifferentDecision).toBe(0)
    expect(v.sameBlock).toEqual({ pairs: 40, same: 40 })
    expect(v.verdict).toBe('agree')
  })
})

describe('reviews after a live op', () => {
  test('left out on both sides for AFTER_LIVE_OP_MS and counted apart; the shadow proposal seconds after still matches', () => {
    // A live entry at 200 s; the shadow proposes it seconds later and again until it has read the op in flight from
    // the live state and the chain, inside the exclusion.
    const live = [...holds(60)].map((r) => (r.at === at(200) ? { ...r, ...enter } : r))
    const shadow = offset(holds(60)).map((r) => (Date.parse(r.at) >= T0 + 207_000 && Date.parse(r.at) <= T0 + 200_000 + AFTER_LIVE_OP_MS / 2 ? { ...r, ...enter } : r))
    const v = compareShadow(live, shadow, window)
    const gone = Math.floor(AFTER_LIVE_OP_MS / 20_000)
    expect(v.excludedAfterLiveOp).toEqual({ live: gone, shadow: gone })
    expect(v.pairs).toBe(60 - gone)
    expect(v.proposalOnlyLive).toEqual([])
    expect(v.proposalOnlyShadow).toEqual([])
    expect(v.verdict).toBe('agree')
  })

  test('a shadow still proposing the live op after the exclusion did not follow the live state: diverge', () => {
    const live = [...holds(60)].map((r) => (r.at === at(200) ? { ...r, ...enter } : r))
    const shadow = offset(holds(60)).map((r) => (Date.parse(r.at) >= T0 + 207_000 && Date.parse(r.at) <= T0 + 200_000 + AFTER_LIVE_OP_MS + 60_000 ? { ...r, ...enter } : r))
    const v = compareShadow(live, shadow, window)
    expect(v.proposalOnlyShadow.length).toBeGreaterThan(0)
    expect(v.verdict).toBe('diverge')
  })

  test('a held live proposal opened no op: nothing is left out', () => {
    const live = holds(40).map((r, i) => (i === 3 ? { ...r, ...enter, held: 'REVIEW_DEDUPED' } : r))
    const v = compareShadow(live, offset(holds(40)), window)
    expect(v.excludedAfterLiveOp).toEqual({ live: 0, shadow: 0 })
  })
})

describe('proposals', () => {
  test('a proposal only live, or only shadow, diverges', () => {
    const base = holds(40, 0)
    const v1 = compareShadow([...base, rec(5000, 5000, enter)], offset(base), window)
    expect(v1.proposalOnlyLive).toHaveLength(1)
    expect(v1.verdict).toBe('diverge')
    const v2 = compareShadow(base, [...offset(base), rec(5000, 5000, enter)], window)
    expect(v2.proposalOnlyShadow).toHaveLength(1)
    expect(v2.verdict).toBe('diverge')
  })
})

test('only the window counts; the shadow errors are reported as given', () => {
  const late = holds(40, 20_000)
  expect(compareShadow(late, late, window).verdict).toBe('insufficient')
  const v = compareShadow(late, late, { ...window, shadowErrors: 3 })
  expect(v.liveReviews).toBe(0)
  expect(v.shadowErrors).toBe(3)
  // Errors and not one review in the window: a shadow that only fails.
  expect(v.verdict).toBe('diverge')
})

describe('parseDecisionLog', () => {
  test('reads the records, counts what is not one; a line from before inputHash is still a record', () => {
    const old = { ...rec(3, 40) } as Partial<DecisionRecord>
    delete old.inputHash
    delete old.reviewMs
    const text = [JSON.stringify(rec(1, 0)), 'not json', JSON.stringify({ at: 'x' }), '', JSON.stringify(rec(2, 20, enter)), JSON.stringify(old)].join('\n')
    const { records, bad } = parseDecisionLog(text)
    expect(records.map((r) => r.block)).toEqual(['1', '2', '3'])
    expect(records[1]!.proposal).toBe(enter.proposal)
    expect(records[2]!.inputHash).toBeUndefined()
    expect(bad).toBe(2)
  })
})

test('shadowErrorsIn counts the engine lines that did not decide', () => {
  const j = ['[engine a] review error: boom', '[engine a] block 1 hold DECIDE_NO_CAPITAL', '[engine b] observation failed OBS_RPC_UNAVAILABLE: x', '[engine b] tick error: y', '[rpc] other'].join('\n')
  expect(shadowErrorsIn(j)).toBe(3)
})

describe('review of #482', () => {
  test('reproduction 1: 41 clean pairs and one same input deciding differently inside a live op exclusion: diverge', () => {
    const live = holds(60).map((r) => (r.at === at(1000) ? { ...r, ...enter } : r))
    // The shadow at the live op's very block: same input, another decision. Inside the exclusion; it still counts.
    const shadow = offset(holds(60)).map((r) => (r.at === at(1027) ? { ...r, at: at(1020), block: '600', inputHash: '0xin600', reason: 'DECIDE_WAIT' } : r))
    const v = compareShadow(live, shadow, window)
    expect(v.pairs).toBeGreaterThanOrEqual(41)
    expect(v.excludedAfterLiveOp.live).toBeGreaterThan(0)
    expect(v.sameInputDifferentDecision).toBe(1)
    expect(v.verdict).toBe('diverge')
  })

  test('reproduction 2: 30 live reviews and 10 shadow reviews never agree', () => {
    const live = holds(30)
    // One shadow review every 60 s, each within 30 s of three live reviews.
    const shadow = holds(10).map((r, i) => ({ ...r, at: at(i * 60 + 20), inputHash: `x${i}` }))
    const v = compareShadow(live, shadow, window)
    expect(v.pairs).toBe(10)
    expect(v.verdict).not.toBe('agree')
    expect(v.verdict).toBe('insufficient')
  })

  test('one to one: the nearest live review takes the shadow review; the others look for their own', () => {
    const live = [rec(1, 0), rec(2, 10), rec(3, 20)]
    const shadow = [rec(9, 11, { inputHash: 'a' }), rec(10, 21, { inputHash: 'b' })]
    const v = compareShadow(live, shadow, window)
    expect(v.pairs).toBe(2)
  })

  test('coverage: 30 pairs but under 80% of the live reviews paired is insufficient', () => {
    const live = holds(40)
    const shadow = offset(holds(40)).slice(0, 31)
    const v = compareShadow(live, shadow, window)
    expect(v.pairs).toBe(31)
    expect(v.pairedLivePct).toBe(77.5)
    expect(v.verdict).toBe('insufficient')
    expect(compareShadow(live, offset(holds(40)).slice(0, 32), window).verdict).toBe('agree')
  })

  test('shadow engine errors over 10% of its reviews: diverge (a regression, not a lack of data)', () => {
    expect(compareShadow(holds(40), offset(holds(40)), { ...window, shadowErrors: 4 }).verdict).toBe('agree')
    const v = compareShadow(holds(40), offset(holds(40)), { ...window, shadowErrors: 5 })
    expect(v.verdict).toBe('diverge')
    expect(v.why).toContain('5 shadow engine error(s) over 40')
  })
})

describe('how the shadow followed the live state (boot v3)', () => {
  const to = T0 + 3_600_000
  const ok = { reloads: 700, failures: 0, parseFailures: 0, longestGapMs: 5_100, failingNow: 0, lastAt: new Date(to - 3_000).toISOString(), lastError: null }
  const agreeing = (gap: ReturnType<typeof followGap>) => compareShadow(holds(AGREE_MIN_PAIRS), offset(holds(AGREE_MIN_PAIRS)), { ...window, followGap: gap })
  test('a shadow taking the live state all along leaves agree as it is; a few short read failures too', () => {
    expect(followGap(ok, to)).toBeNull()
    expect(followGap({ ...ok, failures: 2, longestGapMs: 15_000 }, to)).toBeNull()
    expect(agreeing(followGap(ok, to)).verdict).toBe('agree')
  })
  test('not said, an older report, failing at the end, last taken long before the end, or a long gap mid-run: insufficient', () => {
    const cases = [
      followGap(null, to),
      followGap({ reloads: 700, failures: 0, lastAt: ok.lastAt, lastError: null }, to),
      followGap({ ...ok, failingNow: 4, failures: 4, lastError: 'EACCES' }, to),
      followGap({ ...ok, lastAt: new Date(to - 60_000).toISOString() }, to),
      followGap({ ...ok, lastAt: null }, to),
      // 25 min on the state from before a live op, then back: the end looks healthy.
      followGap({ ...ok, failures: 300, longestGapMs: 25 * 60_000 }, to),
    ]
    for (const gap of cases) {
      expect(gap?.verdict).toBe('insufficient')
      const v = agreeing(gap)
      expect(v.verdict).toBe('insufficient')
      expect(v.why).toBe(gap!.why)
    }
  })
  test('a live state file the new build cannot parse is a divergence of the build', () => {
    const gap = followGap({ ...ok, failures: 1, parseFailures: 1, lastError: 'Unexpected token' }, to)
    expect(gap?.verdict).toBe('diverge')
    expect(agreeing(gap).verdict).toBe('diverge')
  })
  test('a divergence is still reported as one whatever the follow', () => {
    const v = compareShadow(holds(AGREE_MIN_PAIRS), offset(holds(AGREE_MIN_PAIRS)).map((r, i) => (i < 5 ? { ...r, ...enter } : r)), { ...window, followGap: { verdict: 'insufficient', why: 'x' } })
    expect(v.verdict).toBe('diverge')
  })
  test('Monad leaves reviews out longer after a live op than Base', () => {
    expect(AFTER_LIVE_OP_MS_BY_UNIT['mamoru-operator']).toBe(AFTER_LIVE_OP_MS)
    expect(AFTER_LIVE_OP_MS_BY_UNIT['mamoru-operator-monad']).toBeGreaterThanOrEqual(5 * 60_000)
  })
})

describe('reviews every 15 min on phases minutes apart (Base shadow of 4 Dec 2026)', () => {
  const Q = 900_000
  // Per account: live at +8, +23, +38 min; shadow at 0, +15, +30 min (it booted 8 min before the live phase).
  const accounts = Array.from({ length: 17 }, (_, k) => `acc-${k}`)
  const live = accounts.flatMap((a) => [8, 23, 38].map((m, i) => rec(1000 + i, m * 60, { account: a, reviewMs: Q })))
  const shadow = accounts.flatMap((a) => [0, 15, 30].map((m, i) => rec(2000 + i, m * 60, { account: a, reviewMs: Q, inputHash: `0xs${i}` })))
  test('every live review finds its partner: nearest first left one in three alone', () => {
    const v = compareShadow(live, shadow, window)
    expect(v.pairs).toBe(51)
    expect(v.pairedLivePct).toBe(100)
    expect(v.verdict).toBe('agree')
  })
  test('pairOneToOne: the most pairs, then the least distance, never one review twice', () => {
    const l = [rec(1, 480, { reviewMs: Q }), rec(2, 1380, { reviewMs: Q }), rec(3, 2280, { reviewMs: Q })]
    const s = [rec(4, 0), rec(5, 900), rec(6, 1800)]
    const reach = (r: DecisionRecord) => Math.max(30_000, r.reviewMs ?? 0)
    expect(pairOneToOne(l, s, reach).map(([a, b]) => [a.block, b.block])).toEqual([['1', '4'], ['2', '5'], ['3', '6']])
    expect(pairOneToOne([rec(1, 100), rec(2, 110)], [rec(3, 105)], () => 30_000).length).toBe(1)
    expect(pairOneToOne([rec(1, 100)], [rec(3, 100 + 31)], () => 30_000)).toEqual([])
  })
  test('the same proposal one review apart on each side matches; two review periods apart does not', () => {
    const harvest = { kind: 'harvest', reason: 'DECIDE_HARVEST', code: 'DECIDE_HARVEST', proposal: 'harvest|pool:USDC/cbBTC/500' }
    const l = live.map((r) => (r.account === 'acc-0' && r.at === at(23 * 60) ? { ...r, ...harvest } : r))
    const near = shadow.map((r) => (r.account === 'acc-0' && r.at === at(15 * 60) ? { ...r, ...harvest } : r))
    const v = compareShadow(l, near, window)
    expect(v.proposalOnlyLive).toEqual([])
    expect(v.proposalOnlyShadow).toEqual([])
    const far = compareShadow([rec(1, 0, { ...harvest, reviewMs: Q })], [rec(2, 2 * 900 + 60, { ...harvest, reviewMs: Q })], window)
    expect(far.proposalOnlyLive.length).toBe(1)
  })
  test('the window comes from the live log only, capped: a shadow logging a huge period widens nothing', () => {
    const harvest = { kind: 'harvest', reason: 'DECIDE_HARVEST', code: 'DECIDE_HARVEST', proposal: 'harvest|pool:USDC/cbBTC/500' }
    const v = compareShadow([rec(1, 0, { ...harvest, reviewMs: 20_000 })], [rec(2, 600, { ...harvest, reviewMs: 900_000_000 })], window)
    expect(v.proposalOnlyLive.length).toBe(1)
    expect(v.proposalOnlyShadow.length).toBe(1)
    const capped = compareShadow([rec(1, 0, { ...harvest, reviewMs: 900_000_000 })], [rec(2, 3600, { ...harvest })], window)
    expect(capped.proposalOnlyLive.length).toBe(1)
  })
  test('a shadow proposal left out after the live op never takes the partner of a kept one', () => {
    const harvest = { kind: 'harvest', reason: 'DECIDE_HARVEST', code: 'DECIDE_HARVEST', proposal: 'harvest|pool:USDC/cbBTC/500' }
    // Shadow at -15 s (kept), live at 0 (opens the op), shadow again at +5 s (left out after the live op).
    const v = compareShadow([rec(1, 1000, { ...harvest })], [rec(2, 985, { ...harvest }), rec(3, 1005, { ...harvest })], window)
    expect(v.proposalOnlyLive).toEqual([])
    expect(v.proposalOnlyShadow).toEqual([])
    // Base, 15 min, with an exclusion that covers the shadow's next review: shadow 09:57 (kept), live 10:05, shadow 10:12 (left out).
    const b = compareShadow([rec(1, 8 * 60, { ...harvest, reviewMs: Q })], [rec(2, 0, { ...harvest, reviewMs: Q }), rec(3, 15 * 60, { ...harvest, reviewMs: Q })], { ...window, afterLiveOpMs: 10 * 60_000 })
    expect(b.proposalOnlyShadow).toEqual([])
  })

  test('one to one: one live proposal never stands in for two kept shadow proposals', () => {
    const harvest = { kind: 'harvest', reason: 'DECIDE_HARVEST', code: 'DECIDE_HARVEST', proposal: 'harvest|pool:USDC/cbBTC/500' }
    // Both shadow proposals before the live one, so neither is left out after it.
    const v = compareShadow([rec(1, 14 * 60, { ...harvest, reviewMs: Q })], [rec(2, 0, { ...harvest, reviewMs: Q }), rec(3, 10 * 60, { ...harvest, reviewMs: Q })], window)
    expect(v.proposalOnlyShadow.length).toBe(1)
    expect(v.verdict).not.toBe('agree')
  })
})
