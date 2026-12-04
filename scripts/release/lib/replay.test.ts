import { describe, expect, test } from 'bun:test'
import { parseReplayArgs } from '../operator-replay.ts'
import { compareReplay, parseReplayLog, REPLAY_MIN_LINES, sameDecision, type ReplayRecord, type Replayed } from './replay.ts'

const SHA = 'a'.repeat(40)
const rec = (i: number, over: Partial<ReplayRecord['decision']> = {}): ReplayRecord => ({
  v: 1,
  at: new Date(Date.parse('2026-12-04T10:00:00Z') + i * 60_000).toISOString(),
  chainId: 8453,
  account: 'acc-1',
  block: String(100 + i),
  policyHash: '0xp',
  decision: { kind: 'hold', reason: 'DECIDE_IN_RANGE', code: 'DECIDE_HOLD', premiseHash: '0x1', proposal: null, ...over },
  obs: { x: 1 },
})
const same = (r: ReplayRecord): Replayed => ({ record: r, got: { kind: r.decision.kind, reason: r.decision.reason, code: r.decision.code, proposal: r.decision.proposal } })
const window = { from: 0, to: Date.parse('2026-12-05T00:00:00Z') }

describe('replay verdict', () => {
  test('agree: every recorded input decided the same, at least the minimum', () => {
    const v = compareReplay(Array.from({ length: REPLAY_MIN_LINES }, (_, i) => same(rec(i))), window)
    expect(v.verdict).toBe('agree')
  })
  test('insufficient under the minimum', () => {
    expect(compareReplay(Array.from({ length: REPLAY_MIN_LINES - 1 }, (_, i) => same(rec(i))), window).verdict).toBe('insufficient')
  })
  test('one input decided otherwise, or one decide threw on: diverge, even with few inputs', () => {
    const rs = Array.from({ length: 5 }, (_, i) => same(rec(i)))
    const other = compareReplay([...rs, { record: rec(9), got: { kind: 'enter', reason: 'DECIDE_ENTER', code: 'DECIDE_ENTER', proposal: 'enter_swap|pool:X' } }], window)
    expect(other).toMatchObject({ verdict: 'diverge', differing: 1, threw: 0 })
    const threw = compareReplay([...rs, { record: rec(9), got: { error: 'cannot read properties of undefined' } }], window)
    expect(threw).toMatchObject({ verdict: 'diverge', differing: 1, threw: 1 })
    expect(threw.diffs[0]!.candidate).toEqual({ error: 'cannot read properties of undefined' })
  })
  test('a recorded input left out (a line not read, a policy not found) keeps a replay from saying agree', () => {
    const rs = Array.from({ length: REPLAY_MIN_LINES + 5 }, (_, i) => same(rec(i)))
    expect(compareReplay(rs, { ...window, noPolicy: 1 })).toMatchObject({ verdict: 'insufficient', noPolicy: 1 })
    expect(compareReplay(rs, { ...window, bad: 1 })).toMatchObject({ verdict: 'insufficient', bad: 1 })
    expect(compareReplay(rs, window).verdict).toBe('agree')
  })
  test('the premise hash is not compared; kind, reason, code and proposal are', () => {
    const r = rec(1)
    expect(sameDecision(r.decision, { kind: 'hold', reason: 'DECIDE_IN_RANGE', code: 'DECIDE_HOLD', proposal: null })).toBe(true)
    expect(sameDecision(r.decision, { kind: 'hold', reason: 'DECIDE_IN_RANGE', code: 'DECIDE_HOLD', proposal: 'x' })).toBe(false)
    expect(sameDecision(r.decision, { kind: 'hold', reason: 'DECIDE_WAIT_DEPTH', code: 'DECIDE_HOLD', proposal: null })).toBe(false)
  })
})

describe('the replay log as read back', () => {
  test('bigints come back; other versions and odd lines are counted, never guessed at', () => {
    const good = JSON.stringify({ ...rec(1), obs: { x: { $big: '7' } } })
    const { records, bad } = parseReplayLog([good, JSON.stringify({ ...rec(2), v: 9 }), '{', JSON.stringify({ ...rec(3), decision: { kind: 1 } }), ''].join('\n'))
    expect(records).toHaveLength(1)
    expect((records[0]!.obs as { x: bigint }).x).toBe(7n)
    expect(bad).toBe(3)
  })
})

describe('operator:replay arguments', () => {
  test('one full sha; unit and hours checked; anything else refused', () => {
    expect(parseReplayArgs([SHA])).toEqual({ sha: SHA, unit: 'mamoru-operator', hours: 24, dryRun: false })
    expect(parseReplayArgs([SHA, '--unit', 'mamoru-operator-monad', '--hours', '6', '--dry-run'])).toEqual({ sha: SHA, unit: 'mamoru-operator-monad', hours: 6, dryRun: true })
    expect(parseReplayArgs(['abc1234'])).toContain('40 characters')
    expect(parseReplayArgs([SHA, '--unit', 'other'])).toContain('mamoru-operator or')
    expect(parseReplayArgs([SHA, '--hours', '0'])).toContain('whole number')
    expect(parseReplayArgs([SHA, '--hours', '500'])).toContain('1 to 168')
    expect(parseReplayArgs([SHA, '--x'])).toContain('unknown argument')
  })
})
