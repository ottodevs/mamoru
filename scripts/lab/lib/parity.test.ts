// otto/mamoru#623: `lab:parity` on a synthetic record. The Lab itself drives an account and its reviews are written as the
// operator writes them, so all three levels agree; then the record is changed in one place, and the level it belongs to says it.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syntheticDataset } from '../../../packages/backtest/src/fixtures.ts'
import { makeDataset, newWorld, runBacktest, type Dataset, type VaultMarkets } from '../../../packages/backtest/src/index.ts'
import { chargedOf } from '../../../packages/backtest/src/world.ts'
import { decide, type Observation } from '../../../packages/decide/src/index.ts'
import { conservadorLiveV8, ENGINE_SETTINGS_TEMPLATES, policyHash, v7EnginePolicy, withEngineSettings } from '../../../packages/policy/src/index.ts'
import { proposalKey } from '../../../packages/scenarios/driver/engine.ts'
import { replayReplacer } from '../../../apps/mamoru-operator/src/replay-log.ts'
import { merge, same, type Diff } from './compare.ts'
import { KNOWN, knownOf } from './known.ts'
import { cutSpans, harvestsReadAt, sameInput, samePath, sameState, walkedBlocks } from './levels.ts'
import { liveDataset, PRIORITY_FEE, readLandings, readRecord, recordedVaults, withTicks, worldOf, type Review } from './record.ts'

const USDC = 1_000_000n
const T0 = 1_790_900_000
const SAFE = '0x5a7e000000000000000000000000000000000001'
const policy = withEngineSettings(v7EnginePolicy(conservadorLiveV8), { ...ENGINE_SETTINGS_TEMPLATES['conservador + depth 30/500/5, cap 1000']!, capUsdc: 10_000 })
const hash = policyHash(policy)
/** Fees that make a harvest every few hours, on a flat market. */
const full = syntheticDataset({ samples: 700, growth: [0n, 2n ** 128n / 9_000_000n, 2n ** 128n / 600_000_000_000n] })
const vaults: VaultMarkets = Object.fromEntries((['vault:gtUSDCp', 'vault:waBasUSDC'] as const).map((v) => [v, { prices: Array.from({ length: 60 }, (_, h) => ({ time: T0 + h * 3_600, price: 1.02 })) }]))
const FROM = 320
const every = (n: number) => new Set(Array.from({ length: Math.ceil((699 - FROM) / n) }, (_, k) => FROM + k * n))

type Line = { v: 1; at: string; chainId: number; account: string; block: string; policyHash: string; decision: Record<string, unknown>; obs: Observation }
/** An account's reviews, one every other sample. `readAt`: when its books learnt of each harvest. `landAt`: on what state each executed. */
function record(readAt?: ReadonlyMap<number, number>, landAt?: ReadonlyMap<number, number>): Line[] {
  const lines: Line[] = []
  let nonce = 0n
  const seed = { ...newWorld('USDC', 5_000n * USDC), account: SAFE as `0x${string}` }
  runBacktest(full, policy, {
    deposit: 1n, from: FROM, to: 698, vaults, capUsdc: 10_000n * USDC, gas: { priorityFeeWei: PRIORITY_FEE },
    replay: {
      seed, reviewAt: every(2), ...(readAt ? { readAt } : {}), ...(landAt ? { landAt } : {}),
      onReview: (_i, obs) => {
        obs.account.nonce = nonce
        const d = decide(obs, policy)
        if (d.proposal) nonce++
        lines.push({ v: 1, at: new Date(Number(obs.block.timestamp) * 1000).toISOString(), chainId: 8453, account: 'one', block: String(obs.block.number), policyHash: hash, decision: { kind: d.kind, reason: d.reason, code: d.code, premiseHash: d.premiseHash, proposal: d.proposal ? proposalKey(d.proposal) : null }, obs })
      },
    },
  })
  return lines
}
const text = (lines: readonly object[]) => lines.map((l) => `${JSON.stringify(l, replayReplacer)}\n`).join('')
const policies = text([{ v: 1, policyHash: hash, policy }])
/** Public reads that miss half of the reviewed blocks. */
const chain: Dataset = makeDataset(full.chainId, full.pools, full.samples.filter((_, i) => i % 4 !== 0 || i === 0))
const reviewsOf = (lines: readonly object[]) => readRecord([text(lines)], policies).reviews
function levels(reviews: Review[]) {
  const { ds, index } = liveDataset(reviews, chain)
  return { ds, index, a: () => sameInput(reviews), b: () => sameState(reviews, ds, index, vaults), c: () => samePath(reviews, ds, index, vaults) }
}
const lines = record()
const of = (kind: string) => lines.map((l, k) => [l, k] as const).filter(([l]) => String(l.decision.proposal).startsWith(kind))

describe('the record', () => {
  test('accounts are numbers in the order they come, and what is not read is counted', () => {
    const [x, y] = [lines[0]!, lines[1]!]
    const torn = JSON.stringify(x, replayReplacer).slice(0, 90)
    const r = readRecord([`${torn}${text([x])}`, text([{ ...y, account: 'two' }, { ...x, chainId: 143 }, { ...x, policyHash: '0x5a7e' }])], policies)
    expect(r).toMatchObject({ accounts: 2, unread: 1, otherChain: 1, noPolicy: 1 })
    expect(r.reviews.map((v) => v.account)).toEqual([1, 2])
  })
  test('a reviewed block nobody read again takes the recorded price, and its counters from the reads around it', () => {
    const { ds, index } = levels(reviewsOf(lines))
    for (const l of lines) {
      const s = ds.samples[index.get(Number(l.block))!]!
      const real = full.samples.find((f) => f.block === s.block)!
      s.pools.forEach((p, k) => {
        expect(p!.sqrtPriceX96).toBe(real.pools[k]!.sqrtPriceX96)
        expect(Number(real.pools[k]!.feeGrowthGlobal0X128 - p!.feeGrowthGlobal0X128)).toBeLessThanOrEqual(1)
      })
    }
  })
  test('a public read that contradicts the record is left out, and the block is read from its neighbours', () => {
    const l = lines[30]!
    const bad = full.samples.map((s) => (s.block === Number(l.block) ? { ...s, pools: s.pools.map((p) => ({ ...p!, liquidity: p!.liquidity + 1n, feeGrowthGlobal0X128: 0n })) } : s))
    const { ds, index, misread } = liveDataset(reviewsOf(lines), makeDataset(8453, full.pools, bad))
    expect(misread).toBe(1)
    const [got, real] = [ds.samples[index.get(Number(l.block))!]!, full.samples.find((s) => s.block === Number(l.block))!]
    got.pools.forEach((p, k) => {
      expect(p!.liquidity).toBe(real.pools[k]!.liquidity)
      expect(Number(real.pools[k]!.feeGrowthGlobal0X128 - p!.feeGrowthGlobal0X128)).toBeLessThanOrEqual(1)
    })
  })
  test('the counters of the ticks go on the block that was read, and never on one whose own counter is estimated', () => {
    const pool = full.pools[0]!
    const [head, two] = [{ format: 'mamoru-ticks-v1', ticks: [{ pool, tick: -10 }, { pool, tick: 10 }, { pool, tick: 20 }] }, chain.samples.slice(330, 332)]
    const line = (s: (typeof two)[number], more: object = {}) => ({ block: s.block, hash: s.hash, ticks: [['1', '7', '8', '1'], ['0', '0', '0', '0'], null], ...more })
    // The block after them was reviewed and nobody read it: there is a line for it all the same.
    const lost = full.samples.find((s) => s.block > two[1]!.block && !chain.samples.some((c) => c.block === s.block))!
    const { ds, read } = withTicks(chain, text([head, ...two.map((s) => line(s)), line(lost)]))
    expect(read).toBe(2)
    const live = liveDataset(reviewsOf(lines), ds)
    // One the pool had not initialized, and one not read, are not counters.
    for (const s of two) expect(live.ds.samples[live.index.get(s.block)!]!.pools.map((p) => p!.outside)).toEqual(full.pools.map((p): Record<number, readonly [bigint, bigint]> => (p === pool ? { [-10]: [7n, 8n] } : {})))
    expect(live.ds.samples[live.index.get(lost.block)!]!.pools[0]!.outside).toBeUndefined()
    expect(live.estimated).toBe(lines.filter((l) => !chain.samples.some((s) => s.block === Number(l.block))).length)
    expect(live.estimated).toBeGreaterThan(0)
    expect(() => withTicks(chain, text([head, line(two[0]!, { hash: '0x00' })]))).toThrow('has another hash')
    expect(() => withTicks(chain, text([{ ...head, format: 'other' }]))).toThrow('unknown format')
  })
  test('a day and a half hour of reads has to come before a review', () => {
    const early = { ...full, samples: full.samples.slice(200) }
    expect(liveDataset(reviewsOf(lines), makeDataset(8453, full.pools, early.samples)).outside).toBeGreaterThan(0)
  })
  test('the share price of a vault is the largest one seen in each quarter hour', () => {
    const got = recordedVaults(reviewsOf(lines), T0, T0 + 210_000)
    expect(Object.keys(got).length).toBeGreaterThan(0)
    for (const m of Object.values(got)) for (const p of m!.prices) expect(Math.abs(p.price / 1.02 - 1)).toBeLessThan(1e-6)
  })
})

describe('two observations', () => {
  test('are compared by what names an item, not by its place, and a path names the field', () => {
    const at = (pools: object[]) => ({ pools, balances: { USDC: 5n } })
    const [p, q] = [{ name: 'p', tick: 1 }, { name: 'q', tick: 2 }]
    expect(same(merge(at([p, q]), at([q, p]), () => false), at([p, q]))).toBe(true)
    const diffs: Diff[] = []
    const got = merge(at([p, q]), { ...at([{ ...q, tick: 7 }]), balances: { USDC: 6n } }, (x) => x === 'pools[].tick', diffs)
    expect(diffs.map((d) => d.path).sort()).toEqual(['balances.*', 'pools[]', 'pools[].tick'])
    expect(got).toEqual(at([p, { ...q, tick: 7 }]))
  })
  test('the longest entry of the table names a field, never one that only starts alike', () => {
    expect(knownOf('guard.pools.*.feeGrowth24h.fee0')?.path).toBe('guard.pools.*.feeGrowth24h')
    expect(knownOf('guard.pools.*')?.path).toBe('guard.pools.*')
    expect(knownOf('vaults[].assetsX')?.path).toBe('vaults')
    expect(knownOf('slotted')).toBeUndefined()
    expect(new Set(KNOWN.map((k) => k.path)).size).toBe(KNOWN.length)
  })
})

describe('the three levels', () => {
  test('agree on a record the Lab made: with vault deposits, entries and harvests in it', () => {
    for (const kind of ['vault_deposit', 'enter_mint', 'harvest']) expect(of(kind).length).toBeGreaterThan(0)
    const l = levels(reviewsOf(lines))
    expect(l.a()).toMatchObject({ ok: true, replay: { same: lines.length }, base: { 'conservador-live-v8': true } })
    const b = l.b()
    expect(b).toMatchObject({ ok: true, reviews: lines.length, unlisted: {}, all: { decisions: 0 } })
    const c = l.c()
    expect(c).toMatchObject({ ok: true, faults: 0, spans: [{ account: 1, ok: true, ops: { onlyLive: [], onlyLab: [] } }] })
    expect(c.spans[0]!.ops.live).toBeGreaterThan(4)
    expect(c.spans[0]!.parts).toBeUndefined()
  })
  test('a: a decision this build does not take', () => {
    const [x, k] = of('enter_mint')[0]!
    const a = levels(reviewsOf(lines.with(k, { ...x, decision: { ...x.decision, reason: 'DECIDE_IN_RANGE', proposal: null } }))).a()
    expect(a.ok).toBe(false)
    expect(a.replay.same).toBe(lines.length - 1)
  })
  test('b: a field the table does not list, by its name; a listed one further off than its bound', () => {
    const k = lines.findIndex((l) => l.obs.vaults?.some((v) => v.shares > 0n))
    const x = lines[k]!
    const put = (obs: object) => levels(reviewsOf(lines.with(k, { ...x, obs: { ...x.obs, ...obs } as Observation }))).b()
    expect(put({ lastRerangeAt: 1_790_900_123n })).toMatchObject({ ok: true })
    expect(put({ geometry: { odd: 1 } })).toMatchObject({ ok: false, unlisted: { geometry: 1 } })
    const v = x.obs.vaults!
    const off = (by: bigint) => put({ vaults: v.map((y) => ({ ...y, maxWithdraw: y.maxWithdraw + (y.maxWithdraw * by) / 1_000_000n })) })
    expect(off(5n).ok).toBe(true)
    expect(off(5_000n)).toMatchObject({ ok: false, unlisted: { 'vaults[].maxWithdraw': 1 } })
  })
  test('c: an operation the live account did not make, with where they part and by which field', () => {
    const [x, k] = of('harvest')[0]!
    // The operator read less than the fee there: no harvest, and the money stays in the position.
    const poor = { ...x.obs, positions: x.obs.positions.map((p) => ({ ...p, collectable0: 0n, collectable1: 0n })) }
    const d = decide(poor, policy)
    const cut = lines.slice(0, k + 1).with(k, { ...x, obs: poor, decision: { kind: d.kind, reason: d.reason, code: d.code, premiseHash: d.premiseHash, proposal: d.proposal ? proposalKey(d.proposal) : null } })
    const next = { ...lines[k + 1]!, obs: { ...lines[k + 1]!.obs, account: x.obs.account, positions: x.obs.positions, balances: x.obs.balances, ...(x.obs.savings ? { savings: x.obs.savings } : {}) } }
    const { ok, spans } = levels(reviewsOf([...cut, next as Line])).c()
    expect(ok).toBe(false)
    expect(spans[0]).toMatchObject({ ok: false, ops: { onlyLive: [], onlyLab: [{ kind: 'harvest' }] }, parts: { review: k, at: x.at } })
    expect(spans[0]!.parts!.by.every((p) => p.startsWith('positions[].collectable'))).toBe(true)
    expect(spans[0]!.fault).toBeUndefined()
  })
  test('c: money that moved by nobody\'s operation cuts the span, a deposit does not, one that did not land is not made', () => {
    const quiet = lines.findIndex((l, k) => k > 60 && !l.decision.proposal && !lines[k - 1]!.decision.proposal)
    const from = (n: number, change: (o: Observation) => object) => lines.map((l, k) => (k < n ? l : { ...l, obs: { ...l.obs, ...change(l.obs) } as Observation }))
    const { index } = levels(reviewsOf(lines))
    const less = cutSpans(reviewsOf(from(quiet, (o) => ({ balances: { ...o.balances, USDC: o.balances.USDC! - 1n } }))), index)
    expect(less.map((c) => [c.start, c.end])).toEqual([['the record starts', 'money moved without an operation'], ['money moved without an operation', 'the record ends']])
    const more = cutSpans(reviewsOf(from(quiet, (o) => ({ balances: { ...o.balances, USDC: o.balances.USDC! + 70n * USDC } }))), index)
    expect(more).toMatchObject([{ topUps: [{ amount: 70n * USDC }] }])
    // What a mint did not take comes back from the action policy, and the operator lists it as a deposit.
    const k = lines.findIndex((l) => String(l.decision.proposal).startsWith('enter_mint')), [x, y] = [lines[k]!, lines[k + 1]!]
    const listed = (...blocks: bigint[]) => reviewsOf(lines.with(k + 1, { ...y, obs: { ...y.obs, deposits: blocks.map((block, n) => ({ token: 'USDC', amount: BigInt(n + 5), block, txHash: `0x${'5a'.repeat(32)}`, logIndex: n, safe: false })) } as Observation }))
    const landed = Number(x.block) + 1
    expect(cutSpans(listed(BigInt(landed)), index)[0]!.topUps).toEqual([])
    expect(cutSpans(listed(BigInt(landed), BigInt(landed + 1)), index, new Map([[Number(x.block), landed]]))[0]!.topUps).toEqual([{ at: index.get(Number(y.block))!, amount: 6n }])
    const { ds } = levels(listed()), known = new Map([[1, new Map([[Number(x.block), landed]])]])
    expect(samePath(listed(BigInt(landed + 1)), ds, index, vaults, KNOWN, known).spans[0]!.deposits).toBe(1)
    // No operation in between: it is the owner's, with or without that list.
    const q = lines[quiet]!, given = reviewsOf(from(quiet, (o) => ({ balances: { ...o.balances, USDC: o.balances.USDC! + 7n } })).with(quiet, { ...q, obs: { ...q.obs, balances: { ...q.obs.balances, USDC: q.obs.balances.USDC! + 7n }, deposits: [{ token: 'USDC', amount: 7n, block: q.block, txHash: `0x${'5a'.repeat(32)}`, logIndex: 0, safe: false }] } as unknown as Observation }))
    expect(cutSpans(given, index, new Map([[Number(x.block), landed]]))[0]!.topUps).toEqual([{ at: index.get(Number(q.block))!, amount: 7n }])
    const lost = lines.with(quiet, { ...lines[quiet]!, decision: { ...lines[quiet]!.decision, proposal: 'harvest|pool:WETH/USDC/3000' } })
    expect(cutSpans(reviewsOf(lost), index)[0]!.refuse).toEqual([index.get(Number(lost[quiet]!.block))!])
    // Of the accounts no span is run of as well: the second level needs every reviewed block.
    const [r] = reviewsOf(lines) as [Review]
    expect(walkedBlocks([...reviewsOf(lines), { ...r, account: 2, block: 7, obs: { ...r.obs, remote: {} } as unknown as Observation }], index)).toEqual([7, ...lines.map((l) => Number(l.block))])
  })
})

describe('a harvest the operator learnt of later (otto/mamoru#626)', () => {
  const at = (l: Line) => full.samples.findIndex((s) => s.block === Number(l.block))
  const delay = new Map(of('harvest').map(([l]) => [at(l), at(l) + 12]))
  const late = record(delay)

  test('the record says when its books had it', () => {
    const reviews = reviewsOf(late)
    const { index, ds } = levels(reviews)
    const [cut] = cutSpans(reviews, index)
    const got = harvestsReadAt(cut!, index)
    const first = late.find((l) => String(l.decision.proposal).startsWith('harvest'))!
    expect(ds.samples[got.get(index.get(Number(first.block))!)!]!.time - Number(first.obs.block.timestamp)).toBe(12 * 300)
  })
  test('the span fails, and is put down to the fault when that delay alone explains it', () => {
    const c = levels(reviewsOf(late)).c()
    const [s] = c.spans
    expect(s).toMatchObject({ ok: false, fault: 'otto/mamoru#626', delayed: { ok: true } })
    expect(s!.parts!.by.some((p) => p.startsWith('harvested') || p.startsWith('savings'))).toBe(true)
    expect(c).toMatchObject({ ok: false, faults: 1 })
  })
})

test('a replayed position takes its whole share of the fees: the pool it was recorded in has its liquidity already', () => {
  const [k] = [lines.findIndex((l, j) => l.obs.positions.length > 0 && !l.decision.proposal && j > 0)]
  const [r, n] = reviewsOf(lines).slice(k, k + 2) as [Review, Review]
  const [i, j] = [r, n].map((x) => full.samples.findIndex((s) => s.block === x.block)) as [number, number]
  // The pool is not deep here: a share diluted once more would be far below.
  const thin = { ...full, samples: full.samples.map((s) => ({ ...s, pools: s.pools.map((p) => ({ ...p!, liquidity: r.obs.positions[0]!.liquidity })) })) }
  const seen = new Map<number, Observation>()
  runBacktest(thin, policy, { deposit: 1n, from: i, to: j, vaults, capUsdc: 10_000n * USDC, gas: { priorityFeeWei: PRIORITY_FEE }, replay: { seed: worldOf(r), reviewAt: new Set([j]), onReview: (x, obs) => void seen.set(x, obs) } })
  const [was, got] = [r, { obs: seen.get(j)! }].map(({ obs }) => obs.positions[0]!) as [Observation['positions'][number], Observation['positions'][number]]
  const m = full.pools.indexOf(was.pool!)
  const whole = (was.liquidity * (full.samples[j]!.pools[m]!.feeGrowthGlobal1X128 - full.samples[i]!.pools[m]!.feeGrowthGlobal1X128)) / 2n ** 128n
  expect(whole).toBeGreaterThan(50n)
  expect(Math.abs(Number(got.collectable1 - was.collectable1 - whole))).toBeLessThanOrEqual(1)
})

test('after an operation a replayed position starts from nothing: the pool drops what is under a unit', () => {
  const reviews = reviewsOf(lines)
  const sampleAt = (r: Review) => full.samples.findIndex((s) => s.block === r.block)
  let carried = 0
  for (const [k, r] of reviews.entries()) {
    if (!r.decision.proposal?.startsWith('harvest|')) continue
    const pool = r.decision.proposal.split('|')[1]!
    const m = full.pools.indexOf(pool as (typeof full.pools)[number])
    const grown = (from: Review, to: Review) => full.samples[sampleAt(to)]!.pools[m]!.feeGrowthGlobal1X128 - full.samples[sampleAt(from)]!.pools[m]!.feeGrowthGlobal1X128
    for (const later of reviews.slice(k + 1)) {
      const p = later.obs.positions.find((x) => x.pool === pool)!
      expect(p.collectable1).toBe((p.liquidity * grown(r, later)) / 2n ** 128n)
      // What the fraction left by the harvest would have added.
      const before = reviews.slice(0, k).findLast((x) => x.decision.proposal === r.decision.proposal)
      if (before && ((p.liquidity * grown(before, r)) % 2n ** 128n) + ((p.liquidity * grown(r, later)) % 2n ** 128n) >= 2n ** 128n) carried++
      if (later.decision.proposal === r.decision.proposal) break
    }
  }
  expect(carried).toBeGreaterThan(0)
})

describe('an operation lands some blocks after its review', () => {
  const at = (l: Line) => full.samples.findIndex((s) => s.block === Number(l.block))
  const harvests = of('harvest').map(([l]) => at(l))
  const next = new Map(harvests.map((i) => [i, i + 1]))

  test('it executes on the state it landed on: the fees up to there are taken out, and none is lost or counted twice', () => {
    const go = (landAt?: ReadonlyMap<number, number>) => {
      const seen = new Map<number, Observation>()
      const seed = { ...newWorld('USDC', 5_000n * USDC), account: SAFE as `0x${string}` }
      runBacktest(full, policy, { deposit: 1n, from: FROM, to: harvests[0]! + 2, vaults, capUsdc: 10_000n * USDC, gas: { priorityFeeWei: PRIORITY_FEE }, replay: { seed, reviewAt: every(2), ...(landAt ? { landAt } : {}), onReview: (i, obs) => void seen.set(i, obs) } })
      return seen.get(harvests[0]! + 2)!
    }
    const pool = String(of('harvest')[0]![0].decision.proposal).split('|')[1]
    const [now, later] = [go(), go(new Map([[harvests[0]!, harvests[0]! + 1]]))]
    const fees = (o: Observation) => o.positions.find((p) => p.pool === pool)!.collectable1
    expect(Number(fees(now) - 2n * fees(later))).toBeLessThanOrEqual(1)
    expect(fees(later)).toBeGreaterThan(0n)
    const all = (o: Observation) => o.balances.USDC! + o.positions.reduce((n, p) => n + (p.pool === 'pool:WETH/USDC/3000' ? p.collectable1 : p.collectable0), 0n)
    expect(Math.abs(Number(all(now) - all(later)))).toBeLessThanOrEqual(1)
  })
  /** The account from its start to the review after `op`, with that operation landing one sample later. */
  const landing = (op: number, over: { ds?: Dataset; vaults?: VaultMarkets; to?: number } = {}) => {
    const seen = new Map<number, Observation>()
    const seed = { ...newWorld('USDC', 5_000n * USDC), account: SAFE as `0x${string}` }
    const to = over.to ?? op + 2
    runBacktest(over.ds ?? full, policy, { deposit: 1n, from: FROM, to, vaults: over.vaults ?? vaults, capUsdc: 10_000n * USDC, gas: { priorityFeeWei: PRIORITY_FEE }, replay: { seed, reviewAt: new Set([...every(2)].filter((i) => i <= to)), landAt: new Map([[op, op + 1]]), onReview: (i, obs) => void seen.set(i, obs) } })
    return seen
  }
  test('never past the next review, before its own, or after the run', () => {
    const [h] = harvests as [number]
    expect(() => record(undefined, new Map([[h, h + 2]]))).toThrow(`past the review at ${h + 2}`)
    expect(() => record(undefined, new Map([[h, h - 1]]))).toThrow(`cannot land at ${h - 1}`)
    expect(() => landing(h, { to: h })).toThrow(`cannot land at ${h + 1}`)
  })
  test('it takes the pool, the price of the vault and the time of the block it landed in', () => {
    // The price has left the range by then: a mint takes one token only.
    const mint = at(of('enter_mint')[0]![0]), pool = String(of('enter_mint')[0]![0].decision.proposal).split('|')[1]!
    const k = full.pools.indexOf(pool as (typeof full.pools)[number])
    const moved = { ...full, samples: full.samples.map((x, i) => (i !== mint + 1 ? x : { ...x, pools: x.pools.map((q, n) => (n === k ? { ...q!, tick: q!.tick + 5_000, sqrtPriceX96: (q!.sqrtPriceX96 * 1_284n) / 1_000n } : q)) })) }
    const minted = landing(mint), [was, is] = [mint, mint + 2].map((i) => minted.get(i)!) as [Observation, Observation], [p] = is.positions as [Observation['positions'][number]]
    expect(is.positions).toHaveLength(1)
    // And it costs what the pool takes there, rounded up.
    const cost = chargedOf(full.samples[mint + 1]!.pools[k]!.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity)
    const [t0, t1] = pool.slice('pool:'.length).split('/') as ['USDC', 'cbBTC']
    expect([t0, t1].map((t) => (was.balances[t] ?? 0n) - (is.balances[t] ?? 0n))).toEqual([cost.amount0, cost.amount1])
    expect(landing(mint, { ds: moved }).get(mint + 2)!.positions).toHaveLength(0)
    // The price of the vault doubles in that sample.
    const put = at(of('vault_deposit')[0]![0])
    const doubled = Object.fromEntries(Object.keys(vaults).map((v) => [v, { prices: full.samples.map((x, i) => ({ time: x.time, price: i > put ? 2.04 : 1.02 })) }])) as VaultMarkets
    const shares = (o: Observation) => Object.values(o.vaults ?? {}).reduce((n, v) => n + (v?.shares ?? 0n), 0n)
    const [then, now] = [shares(landing(put, { vaults: doubled }).get(put + 2)!), shares(landing(put).get(put + 2)!)]
    expect(then).toBeGreaterThan(0n)
    expect(Math.abs(Number(now - 2n * then))).toBeLessThanOrEqual(2)
    // What a harvest leaves to sell is dated when it landed.
    const [h] = harvests as [number]
    expect(Object.values(landing(h).get(h + 2)!.harvested ?? {}).map((x) => x!.since)).toEqual([full.samples[h + 1]!.time])
  })
  test('a span that fails is walked again with what is known of its landings, and still fails', () => {
    const delay = new Map(harvests.map((i) => [i, i + 12]))
    const late = reviewsOf(record(delay, next))
    const { ds, index } = levels(late)
    const landings = new Map([[1, new Map(harvests.map((i) => [full.samples[i]!.block, full.samples[i + 1]!.block + 1]))]])
    expect(walkedBlocks(late, index, landings)).toContain(full.samples[harvests[0]! + 1]!.block)
    const [s] = samePath(late, ds, index, vaults, KNOWN, landings).spans
    expect(s).toMatchObject({ ok: false, landed: { ok: true, diffBps: 0 } })
    expect(s!.landed!.known).toBeGreaterThan(0)
    expect(samePath(late, ds, index, vaults).spans[0]!.landed).toBeUndefined()
    // One that passes is walked once.
    const good = reviewsOf(lines), fine = levels(good)
    expect(samePath(good, fine.ds, fine.index, vaults, KNOWN, landings).spans[0]).toMatchObject({ ok: true })
    expect(samePath(good, fine.ds, fine.index, vaults, KNOWN, landings).spans[0]!.landed).toBeUndefined()
  })
  test('the block comes from the one confirmed operation of that kind and pool before the next review', () => {
    const dir = mkdtempSync(join(tmpdir(), 'landings-'))
    try {
      const reviews = reviewsOf(lines)
      expect(readLandings(dir, reviews)).toBeNull()
      const mine = reviews.filter((r) => r.decision.proposal?.startsWith('harvest|'))
      const [kind, pool] = mine[0]!.decision.proposal!.split('|')
      const op = (block: number, more: object = {}) => ({ opId: `eng-${block}`, state: 'confirmed', step: kind, pool, block, ...more })
      const read = (ops: object[]) => {
        writeFileSync(join(dir, 'accounts.json'), JSON.stringify({ accounts: { x: { ctx: { address: SAFE.toUpperCase().replace('0X', '0x') }, ops } } }))
        return readLandings(dir, reviews)!.get(1)?.get(mine[0]!.block)
      }
      const b = mine[0]!.block
      const until = reviews[reviews.indexOf(mine[0]!) + 1]!.block
      expect(read([op(b + 3), op(until + 1), op(b)])).toBe(b + 3)
      expect(read([op(until)])).toBe(until)
      for (const ops of [[], [op(b + 3), op(b + 4)], [op(b + 3, { state: 'failed' })], [op(b + 3, { step: 'rerange' })], [op(b + 3, { pool: 'pool:other' })], [op(b + 3, { opId: 'own-1' })]]) expect(read(ops)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})
