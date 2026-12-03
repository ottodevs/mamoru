import { describe, expect, test } from 'bun:test'
import { AGREE_MIN_MATCHED, compareShadow, parseDecisionLog, shadowErrorsIn, type DecisionRecord } from './shadow-compare.ts'

const T0 = Date.parse('2026-12-03T10:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

function rec(block: number, s: number, over: Partial<DecisionRecord> = {}): DecisionRecord {
  return { at: at(s), chainId: 8453, account: 'acc-1', block: String(block), kind: 'hold', reason: 'DECIDE_NO_CAPITAL', code: 'DECIDE_HOLD', premiseHash: '0x1', proposal: null, held: null, ...over }
}

/** `n` holds at blocks 100.., each side reviewing at the same blocks. */
const holds = (n: number, s0 = 0) => Array.from({ length: n }, (_, i) => rec(100 + i, s0 + i * 20))
const window = { from: T0 - 60_000, to: T0 + 3_600_000 }
const enter = { kind: 'enter', reason: 'DECIDE_ENTER', code: 'DECIDE_ENTER', proposal: 'enter_swap|pool:USDC/cbBTC/500' }

describe('compareShadow', () => {
  test('agree: enough matched reviews, all the same, no proposal on one side only', () => {
    const v = compareShadow(holds(AGREE_MIN_MATCHED), holds(AGREE_MIN_MATCHED), window)
    expect(v.verdict).toBe('agree')
    expect(v.matchedReviews).toBe(AGREE_MIN_MATCHED)
    expect(v.sameDecisionPct).toBe(100)
  })

  test('insufficient under the minimum of matched reviews, even when all agree', () => {
    const v = compareShadow(holds(AGREE_MIN_MATCHED - 1), holds(AGREE_MIN_MATCHED - 1), window)
    expect(v.verdict).toBe('insufficient')
    expect(v.why).toContain('29 matched')
  })

  test('reviews pair on the exact account, chain and block only', () => {
    const live = holds(40)
    const shadow = holds(40).map((r) => ({ ...r, block: String(Number(r.block) + 1000) }))
    expect(compareShadow(live, shadow, window).matchedReviews).toBe(0)
    const otherChain = holds(40).map((r) => ({ ...r, chainId: 143 }))
    expect(compareShadow(live, otherChain, window).matchedReviews).toBe(0)
  })

  test('diverge under 99% the same, with the differing reviews listed', () => {
    const live = holds(100)
    const shadow = holds(100).map((r, i) => (i < 2 ? { ...r, reason: 'DECIDE_WAIT' } : r))
    const v = compareShadow(live, shadow, window)
    expect(v.sameDecision).toBe(98)
    expect(v.verdict).toBe('diverge')
    expect(v.differing[0]).toEqual({ account: 'acc-1', chainId: 8453, block: '100', live: { kind: 'hold', reason: 'DECIDE_NO_CAPITAL', proposal: null }, shadow: { kind: 'hold', reason: 'DECIDE_WAIT', proposal: null } })
    // One in a hundred is within the bound.
    expect(compareShadow(live, holds(100).map((r, i) => (i === 0 ? { ...r, reason: 'DECIDE_WAIT' } : r)), window).verdict).toBe('agree')
  })

  test('a proposal matches the same key on the other side within 90 s, at any block', () => {
    const live = [...holds(40), rec(500, 1000, enter)]
    const shadow = [...holds(40), rec(517, 1000 + 85, enter), rec(530, 1000 + 120, enter)]
    const v = compareShadow(live, shadow, window)
    // The shadow's second proposal is 120 s from the live one: on the shadow side only.
    expect(v.proposalOnlyLive).toEqual([])
    expect(v.proposalOnlyShadow.map((p) => p.block)).toEqual(['530'])
    expect(v.verdict).toBe('diverge')
  })

  test('a proposal only live (the shadow never proposed it) diverges', () => {
    const v = compareShadow([...holds(40), rec(500, 1000, enter)], holds(40), window)
    expect(v.proposalOnlyLive).toHaveLength(1)
    expect(v.verdict).toBe('diverge')
  })

  test('another key, account or chain is not a match', () => {
    const live = [...holds(40), rec(500, 1000, enter)]
    for (const s of [{ ...enter, proposal: 'enter_swap|pool:WETH/USDC/3000' }, enter]) {
      const other = s === enter ? rec(500, 1000, { ...enter, account: 'acc-2' }) : rec(500, 1000, s)
      expect(compareShadow(live, [...holds(40), other], window).proposalOnlyLive).toHaveLength(1)
    }
  })

  test('a held proposal opens no op: it is compared as a review, not as a proposal', () => {
    const v = compareShadow([...holds(40), rec(500, 1000, { ...enter, held: 'REVIEW_DEDUPED' })], holds(40), window)
    expect(v.proposalOnlyLive).toEqual([])
    expect(v.verdict).toBe('agree')
  })

  test('only the window counts; the shadow errors are reported as given', () => {
    const late = holds(40, 7200)
    const v = compareShadow(late, late, { ...window, shadowErrors: 3 })
    expect(v.liveReviews).toBe(0)
    expect(v.verdict).toBe('insufficient')
    expect(v.shadowErrors).toBe(3)
  })

  test('a block reviewed twice on one side counts once', () => {
    const live = holds(40)
    const v = compareShadow([...live, ...live], live, window)
    expect(v.matchedReviews).toBe(40)
  })
})

describe('parseDecisionLog', () => {
  test('reads the records, counts what is not one', () => {
    const text = [JSON.stringify(rec(1, 0)), 'not json', JSON.stringify({ at: 'x' }), '', JSON.stringify(rec(2, 20, enter))].join('\n')
    const { records, bad } = parseDecisionLog(text)
    expect(records.map((r) => r.block)).toEqual(['1', '2'])
    expect(records[1]!.proposal).toBe(enter.proposal)
    expect(bad).toBe(2)
  })
})

test('shadowErrorsIn counts the engine lines that did not decide', () => {
  const j = ['[engine a] review error: boom', '[engine a] block 1 hold DECIDE_NO_CAPITAL', '[engine b] observation failed OBS_RPC_UNAVAILABLE: x', '[engine b] tick error: y', '[rpc] other'].join('\n')
  expect(shadowErrorsIn(j)).toBe(3)
})
