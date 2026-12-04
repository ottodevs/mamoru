import { describe, expect, test } from 'bun:test'
import type { OpView } from '@mamoru/domain'
import { engineStepMoved } from '../../src/web/api/queries.ts'
import { v23Ops, v23PlanOps } from '../../src/web/fixtures/money.ts'
import { historyRows } from '../../src/web/lib/history.ts'
import { activePlan, recentMovePool, stepLabels } from '../../src/web/lib/plan.ts'

// otto/mamoru#486 (8.2, mockup v32): a range move as a plan in Working capital, then one grouped History row.

const NOW = Date.parse('2026-12-02T12:00:00.000Z')
const POOL = 'pool:WETH/USDC/3000'
const at = (min: number) => new Date(NOW - min * 60_000).toISOString()
const eng = (id: string, step: OpView['step'], min: number, patch: Partial<OpView> = {}): OpView => ({ opId: `eng-1-1-${id}-${step}`, kind: step === 'rerange' ? 'reduce' : 'enter', state: 'confirmed', step, pool: POOL, updatedAt: at(min), ...patch })
const idle = { progress: null, engine: { placing: false, nextReviewAt: null } }
const placing = { progress: null, engine: { placing: true, nextReviewAt: null } }

describe('activePlan', () => {
  test('mid swap: step 2 of 3, the close done, the swap with its amounts now, the open next', () => {
    const p = activePlan(v23PlanOps('running', NOW), idle, NOW)!
    expect(p.line).toBe('Mamoru is moving your WETH / USDC pool to a new range.')
    expect(p.title).toBe('Moving the WETH / USDC pool to a new range')
    expect(p.at).toBe(2)
    expect(p.steps.map((s) => s.state)).toEqual(['done', 'now', 'next'])
    expect(stepLabels(p.steps)).toEqual(['1 of 3 · Take the position out of the old range', '2 of 3 · Swap 41.20 USDC for 0.0115 WETH', '3 of 3 · Put it back in a new range'])
  })
  test('closed, the engine deciding the next step: the swap stands in as step 2, running', () => {
    const p = activePlan([eng('a', 'rerange', 2, { why: 'out' })], placing, NOW)!
    expect(p.at).toBe(2)
    expect(stepLabels(p.steps)[1]).toBe('2 of 3 · Swap to balance the two tokens')
    expect(p.steps[1]!.state).toBe('now')
  })
  test('an open without a swap: the plan is two steps', () => {
    const p = activePlan([eng('a', 'rerange', 2), eng('c', 'enter_mint', 1, { state: 'submitted', tickLower: -194975, tickUpper: -193945 })], idle, NOW)!
    expect(stepLabels(p.steps)).toEqual(['1 of 2 · Take the position out of the old range', '2 of 2 · Put it back in 3,410 – 3,780'])
    expect(p.at).toBe(2)
  })
  test('a close the engine left (nothing in flight, not placing) is no plan; a finished move is none either', () => {
    expect(activePlan([eng('a', 'rerange', 2)], idle, NOW)).toBeNull()
    expect(activePlan([eng('a', 'rerange', 2)], undefined, NOW)).toBeNull()
    expect(activePlan(v23PlanOps('done', NOW), placing, NOW)).toBeNull()
  })
  test('an op in flight in the pool keeps the move live', () => {
    expect(activePlan([eng('a', 'rerange', 2)], { progress: { step: 'swapping', pool: POOL, since: at(0) }, engine: { placing: false, nextReviewAt: null } }, NOW)?.at).toBe(2)
  })
  test('a merge says so and plans no swap', () => {
    const p = activePlan([eng('a', 'rerange', 2, { why: 'merge' })], placing, NOW)!
    expect(p.title).toBe('Merging the two WETH / USDC positions')
    expect(stepLabels(p.steps)).toEqual(['1 of 2 · Take the second position out', '2 of 2 · Add it to the other position'])
  })
})

describe('History with a plan (8.2)', () => {
  test('the live move is left out of History while Working capital shows it', () => {
    const ops = [...v23PlanOps('running', NOW), ...v23Ops(NOW)]
    const live = activePlan(ops, idle, NOW)!.id
    expect(historyRows(ops, { now: NOW }).some((r) => r.id === live)).toBe(true)
    expect(historyRows(ops, { now: NOW, live }).some((r) => r.id === live)).toBe(false)
  })
  test('done: one row, "Moved X to a new range", "3 steps" and its steps', () => {
    const rows = historyRows([...v23PlanOps('done', NOW), ...v23Ops(NOW)], { now: NOW })
    const r = rows.find((x) => x.id === 'eng-9-1-op-21-rerange')!
    expect(r).toMatchObject({ bucket: 'pools', text: 'Moved WETH / USDC to a new range', detail: '3 steps', tone: 'done' })
    expect(r.steps).toEqual(['1 of 3 · Take the position out of the old range', '2 of 3 · Swap 41.20 USDC for 0.0115 WETH', '3 of 3 · Put it back in 3,410 – 3,780'])
    expect(rows.filter((x) => /op-2[123]-/.test(x.id)).length).toBe(1)
  })
})

describe('engineStepMoved', () => {
  test('a new step, a new pool or placing flipping asks the history again; the same reading does not', () => {
    const a = { progress: { step: 'reranging' as const, pool: POOL, since: at(2) }, engine: { placing: false, nextReviewAt: null } }
    expect(engineStepMoved(a, structuredClone(a))).toBe(false)
    expect(engineStepMoved(a, { ...a, progress: { ...a.progress, step: 'swapping', since: at(0) } })).toBe(true)
    expect(engineStepMoved(a, { progress: null, engine: { placing: true, nextReviewAt: null } })).toBe(true)
    expect(engineStepMoved(undefined, a)).toBe(false)
  })
})

// otto/mamoru#549: money a range move left out of its new range waits to rejoin that pool, for the move's window only.
describe('recentMovePool', () => {
  test('names the pool of a range move of the last hours, settled or not; none later or without a move', () => {
    const done = recentMovePool(v23PlanOps('done', NOW), NOW)
    expect(done).not.toBeNull()
    expect(recentMovePool(v23PlanOps('running', NOW), NOW)).toBe(done)
    expect(recentMovePool(v23PlanOps('done', NOW), NOW + 7 * 60 * 60 * 1000)).toBeNull()
    expect(recentMovePool([], NOW)).toBeNull()
    // An op after the move (here a deposit): idle money is no longer only the move's left-over.
    const ops = v23PlanOps('done', NOW)
    const last = ops.reduce((m, o) => (o.updatedAt > m.updatedAt ? o : m))
    const later = { ...last, opId: 'dep-later', kind: 'deposit', state: 'confirmed', step: undefined, pool: undefined, updatedAt: new Date(Date.parse(last.updatedAt) + 60_000).toISOString(), block: last.block !== undefined ? last.block + 10 : undefined } as unknown as OpView
    expect(recentMovePool([...ops, later], NOW + 120_000)).toBeNull()
  })
})
