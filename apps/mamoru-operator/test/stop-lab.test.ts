// otto/mamoru#649 (spec 023 SP-06): a run of the Lab whose stop is read by the operator's book, told nothing of what moved, against the
// same run with the published rule, which is told. The 43 windows are in specs/004-loss-control/results/stop-holdings-2026-12-30.md.
import { describe, expect, test } from 'bun:test'
import { conservadorLiveV2, type PolicyVersion, type Stop } from '@mamoru/policy'
import { syntheticDataset } from '../../../packages/backtest/src/fixtures.ts'
import { runBacktest } from '../../../packages/backtest/src/run.ts'
import { operatorStop } from './lab-stop.ts'

const DEPOSIT = 1_000_000_000n
const HAND: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }
const policy = (stop: Stop): PolicyVersion => ({ ...conservadorLiveV2, buckets: conservadorLiveV2.buckets.map((b) => ({ ...b, preference: b.id === 'stables' ? 5000 : 2500 })), stop })

describe('the book of the operator in the Lab', () => {
  test.each([['hand', HAND], ['ema', { ...HAND, reentry: 'ema' }], ['decay', { ...HAND, reentry: { decayDays: 3 } }]] as [string, Stop][])('%s: a fall and the way back with fees, money in and money out: the shares, the high and the end are those of the run that was told', (_name, stop) => {
    // Hourly: down a third in two days, flat for one, and back up; 0.05 % a day of fees or so.
    const at = (i: number) => -Math.round(i < 20 ? 0 : i < 70 ? (i - 20) * 160 : i < 94 ? 8_000 : Math.max(0, 8_000 - (i - 94) * 90))
    const ds = syntheticDataset({ samples: 190, step: 3_600, tick: (k, i) => (k === 1 ? -at(i) : k === 2 ? at(i) : 0), growth: [0n, 1n << 100n, 1n << 100n] })
    const config = { deposit: DEPOSIT, topUps: [{ at: 40, amount: DEPOSIT / 4n }, { at: 120, amount: DEPOSIT / 200n }], withdrawals: [{ at: 60, shareBps: 3000 }, { at: 100, shareBps: 40 }] }
    const p = policy(stop)
    const told = runBacktest(ds, p, config)
    const book = operatorStop(p, new Set([40, 60, 100, 120].map((i) => ds.samples[i]!.time)))
    const own = runBacktest(ds, p, { ...config, stopRead: book.read })
    const usdc = (x: bigint) => Number(x) / 1e6
    expect(told.stop!.minShareBps).toBeLessThan(4_500)
    expect(Math.abs(usdc(own.metrics.end) - usdc(told.metrics.end))).toBeLessThan(usdc(DEPOSIT) * 0.002)
    expect(Math.abs(own.stop!.nearestBps - told.stop!.nearestBps)).toBeLessThanOrEqual(15)
    expect([own.stop!.unread, own.stop!.minShareBps, own.stop!.zeros.length]).toEqual([0, told.stop!.minShareBps, told.stop!.zeros.length])
    // The high after each move of the share, one read more or less.
    for (const c of own.stop!.changes) expect(told.stop!.changes.some((x) => Math.abs(x.time - c.time) <= 7_200 && Math.abs(usdc(x.high) / usdc(c.high) - 1) < 0.006)).toBe(true)
    // What the trades cost, in bps of the account: out, or part of a loss. The fees are far under the slack.
    expect(book.seen.over).toBe(0)
    expect(book.seen.out + book.seen.lost).toBeLessThan(25)
    expect([book.seen.gain > 0, book.seen.ofSlack < 0.05]).toEqual([true, true])
  }, 60_000)
})
