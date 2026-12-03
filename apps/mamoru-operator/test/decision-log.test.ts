// otto/mamoru#523: one JSON line per review that reached a decision, bounded, and never in the way of the review.
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conservadorLabV1, conservadorLiveV2 } from '@mamoru/policy'
import type { Observation } from '@mamoru/decide'
import { DECISION_LOG, DECISION_LOG_OLD, DecisionLog, inputHashOf, type DecisionLine } from '../src/decision-log.ts'

const root = mkdtempSync(join(tmpdir(), 'decision-log-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const line = (block: number, over: Partial<DecisionLine> = {}): DecisionLine => ({
  at: '2026-12-03T10:00:00.000Z',
  chainId: 8453,
  account: 'acc-1',
  block: String(block),
  kind: 'enter',
  reason: 'DECIDE_ENTER',
  code: 'DECIDE_ENTER',
  premiseHash: '0xabc',
  proposal: 'enter_swap|pool:USDC/cbBTC/500',
  held: null,
  inputHash: '0x01',
  reviewMs: 20_000,
  ...over,
})

describe('the decision log', () => {
  test('one JSON line per decision, with exactly the fields the compare reads', () => {
    const dir = mkdtempSync(join(root, 'shape-'))
    const log = new DecisionLog(dir)
    log.append(line(100))
    log.append(line(101, { kind: 'hold', reason: 'DECIDE_NO_CAPITAL', code: 'DECIDE_HOLD', proposal: null, held: null }))
    log.append(line(102, { held: 'REVIEW_DEDUPED' }))
    const rows = readFileSync(join(dir, DECISION_LOG), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l))
    expect(rows).toHaveLength(3)
    expect(Object.keys(rows[0]).sort()).toEqual(['account', 'at', 'block', 'chainId', 'code', 'held', 'inputHash', 'kind', 'premiseHash', 'proposal', 'reason', 'reviewMs'])
    expect(rows[1]).toMatchObject({ block: '101', proposal: null, held: null })
    expect(rows[2].held).toBe('REVIEW_DEDUPED')
    expect(log.errors).toBe(0)
  })

  test('past the bound it rotates to one older file and starts again', () => {
    const dir = mkdtempSync(join(root, 'rotate-'))
    const one = JSON.stringify(line(1)).length + 1
    const log = new DecisionLog(dir, one * 3)
    for (let i = 0; i < 5; i++) log.append(line(i))
    const cur = readFileSync(join(dir, DECISION_LOG), 'utf8').trimEnd().split('\n')
    const old = readFileSync(join(dir, DECISION_LOG_OLD), 'utf8').trimEnd().split('\n')
    expect(old.map((l) => JSON.parse(l).block)).toEqual(['0', '1', '2'])
    expect(cur.map((l) => JSON.parse(l).block)).toEqual(['3', '4'])
  })

  test('a write that fails is counted and never thrown into the review', () => {
    const dir = mkdtempSync(join(root, 'fail-'))
    const log = new DecisionLog(dir, 1_000, {
      appendFileSync: () => {
        throw new Error('ENOSPC')
      },
      statSync: () => {
        throw new Error('ENOENT')
      },
      renameSync: () => {},
    } as never)
    expect(() => log.append(line(1))).not.toThrow()
    expect(() => log.append(line(2))).not.toThrow()
    expect(log.errors).toBe(2)
    expect(existsSync(join(dir, DECISION_LOG))).toBe(false)
  })

  test('a state dir that is gone: counted, not thrown', () => {
    const log = new DecisionLog(join(root, 'missing', 'dir'))
    expect(() => log.append(line(1))).not.toThrow()
    expect(log.errors).toBe(1)
  })
})

describe('inputHashOf', () => {
  const obs = (over: Record<string, unknown> = {}) =>
    ({ chainId: 8453, block: { number: 100n, hash: '0xaa', timestamp: 1_000n }, safeBlock: { number: 98n, hash: '0xbb' }, balances: { USDC: 5n }, positions: [], ...over }) as unknown as Observation
  test('the block number and hash and the safe block do not move it: decide reads none of them', () => {
    expect(inputHashOf(obs({ block: { number: 101n, hash: '0xcc', timestamp: 1_000n }, safeBlock: { number: 99n, hash: '0xdd' } }), conservadorLiveV2)).toBe(inputHashOf(obs(), conservadorLiveV2))
  })
  test('the timestamp (decide reads it), any other field and the policy do', () => {
    const h = inputHashOf(obs(), conservadorLiveV2)
    expect(inputHashOf(obs({ block: { number: 100n, hash: '0xaa', timestamp: 1_002n } }), conservadorLiveV2)).not.toBe(h)
    expect(inputHashOf(obs({ balances: { USDC: 6n } }), conservadorLiveV2)).not.toBe(h)
    expect(inputHashOf(obs(), conservadorLabV1)).not.toBe(h)
  })
})
